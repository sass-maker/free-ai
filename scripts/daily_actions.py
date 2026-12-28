"""Send one content-free aggregate from the trusted main Actions workflow."""
import json
import os
import re
import tomllib
from datetime import datetime, timedelta, timezone
from http.client import HTTPSConnection
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit
from uuid import UUID

DESTINATION = "https://health.sassmaker.com/v1/fleet/daily-actions"
CAP = 10000
# No date-leading index. Bound all source reads before filtering. An absent
# day is unknown because analytics writes are best effort. Count recorded
# gateway successes (including automated traffic), never people or prompts.
SQL = f"""
WITH recent AS MATERIALIZED (
  SELECT date, successful_requests AS ok, failed_requests AS failed, total_requests AS total
  FROM project_analytics ORDER BY rowid DESC LIMIT {CAP + 1}
)
SELECT CASE WHEN (SELECT count(*) FROM recent) > {CAP} THEN -1
  WHEN count(*) = count(CASE WHEN typeof(ok) = 'integer' AND ok >= 0
    AND typeof(failed) = 'integer' AND failed >= 0
    AND typeof(total) = 'integer' AND total = ok + failed THEN 1 END)
  THEN sum(ok) END AS total FROM recent WHERE date = ?
"""


class ReadLimitExceeded(ValueError):
    """A capped source cannot establish a complete day."""


def exchange(url, token, body=None):
    # No redirects, retries, HTTP debug output or response logging.
    target = urlsplit(url)
    connection = HTTPSConnection(target.hostname, timeout=20)
    try:
        connection.request(
            "GET" if body is None else "POST",
            target.path + ("?" + target.query if target.query else ""),
            None if body is None else json.dumps(body),
            {"Authorization": "Bearer " + token, "Content-Type": "application/json"},
        )
        response = connection.getresponse()
        if not 200 <= response.status < 300:
            raise ValueError()
        if url != DESTINATION:
            return json.loads(response.read(65536))
    finally:
        connection.close()


def identity_url(raw):
    target = urlsplit(raw)
    if target.scheme != "https" or not re.fullmatch(
        r"[a-z0-9.-]+\.actions\.githubusercontent\.com", target.netloc
    ):
        raise ValueError()
    params = parse_qsl(target.query, keep_blank_values=True)
    if any(key == "audience" for key, _ in params):
        raise ValueError()
    return target._replace(query=urlencode(params + [("audience", DESTINATION)])).geturl()


def report(now, env, bindings, send=exchange):
    account = env["CLOUDFLARE_ACCOUNT_ID"]
    if not re.fullmatch("[a-fA-F0-9]{32}", account):
        raise ValueError()
    database, = [UUID(row["database_id"]) for row in bindings if row["binding"] == "GATEWAY_DB"]
    day = (now.astimezone(timezone.utc).date() - timedelta(days=1)).isoformat()
    response = send(
        f"https://api.cloudflare.com/client/v4/accounts/{account}/d1/database/{database}/query",
        env["CLOUDFLARE_API_TOKEN"],
        {"sql": SQL, "params": [day]},
    )
    result, = response["result"]
    row, = result["results"]
    count = row["total"]
    if response["success"] is not True or result["success"] is not True:
        raise ValueError()
    if type(count) is int and count == -1:
        raise ReadLimitExceeded()
    if type(count) is not int or not 0 <= count <= 1_000_000:
        raise ValueError()
    identity = send(identity_url(env["ACTIONS_ID_TOKEN_REQUEST_URL"]),
                    env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"])
    send(DESTINATION, identity["value"], {"date": day, "count": count})


if __name__ == "__main__":
    try:
        with Path("wrangler.toml").open("rb") as config:
            report(datetime.now(timezone.utc), os.environ, tomllib.load(config)["d1_databases"])
    except ReadLimitExceeded:
        raise SystemExit("Daily report unavailable within read budget.") from None
    except Exception:
        raise SystemExit("Daily gateway reporting unavailable.") from None
