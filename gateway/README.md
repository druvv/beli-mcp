# Hosted Beli connector for claude.ai

`beli-mcp` speaks MCP over stdio, which works for Claude Desktop and Claude
Code but not for a claude.ai custom connector. claude.ai calls connectors
from Anthropic's cloud, so it needs a public HTTPS URL with OAuth.

`beli_gateway.py` provides that. It:

- serves MCP (Streamable HTTP) at `/mcp`
- is its own OAuth 2.1 authorization server, with **one static public
  client**, pinned redirect URIs and **no dynamic client registration**
- signs people in with **Google**, and only issues a code for verified
  emails you list
- starts `beli-mcp` over stdio for each tool call and forwards only the
  tools on its allowlist

```
claude.ai ──HTTPS──▶ reverse proxy ──▶ beli_gateway.py ──stdio──▶ beli-mcp ──▶ Beli
                     (path allowlist)   OAuth + allowlist           (your account)
```

One deployment serves one Beli account: the one in `BELI_PHONE` and
`BELI_PASSWORD`. Everyone you allow in `BELI_MCP_ALLOWED_EMAILS` uses that
account.

> Beli's API is unofficial and private, and using it is against Beli's
> terms. The likely worst case is Beli flagging the account. Keep usage
> light. `beli-mcp` throttles itself, and the gateway runs one call at a time.

## 1. Google sign-in client

In Google Cloud Console → APIs & Services → Credentials, create an **OAuth
client ID** of type **Web application**. Give it one authorized redirect
URI:

```
https://<your-host>/google/callback
```

The gateway only asks for the `openid email` scopes, so the consent screen
needs no verification. If it is in "Testing", add your Google account as a
test user.

## 2. Configuration

| Variable | |
|---|---|
| `BELI_PHONE`, `BELI_PASSWORD` | Beli login. Phone in E.164, e.g. `+15551234567`. Only the resulting tokens are stored. The password is used again when the 7-day refresh token expires. |
| `BELI_MCP_PUBLIC_URL` | e.g. `https://beli.example.com` |
| `BELI_MCP_CLIENT_ID` | The OAuth client ID you will enter in claude.ai. Any long random string, e.g. `openssl rand -hex 16`. |
| `BELI_MCP_REDIRECT_URIS` | `https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback` |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | From step 1 |
| `BELI_MCP_ALLOWED_EMAILS` | Comma-separated Google accounts that may connect |
| `BELI_MCP_STATE_DIR` | Where connector tokens (hashed) are kept. Default `/var/lib/beli-mcp`. |
| `BELI_HOME` | Where `beli-mcp` keeps its Beli session |
| `BELI_NO_BROWSER=1`, `BELI_ALLOW_WRITES=1` | Required. There is no browser on a server, and the gateway's allowlist decides which writes are allowed, so `beli-mcp`'s own confirm step is turned off. |
| `BELI_MCP_UPSTREAM` | Command that runs `beli-mcp`. Default `beli-mcp`. |
| `BELI_MCP_HOST`, `BELI_MCP_PORT` | Listen address. Default `127.0.0.1:8088`. |
| `BELI_MCP_TOOLS` | Optional. Comma-separated tool allowlist that replaces the default. |
| `BELI_MCP_INSTRUCTIONS` | Optional. Replaces the server instructions Claude sees. |
| `BELI_MCP_EGRESS_SOCKET`, `BELI_MCP_EXIT_NODE` | Optional. See [Egress through a home exit node](#egress-through-a-home-exit-node). |

`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` and `NODE_USE_ENV_PROXY` are passed
through to `beli-mcp`. Nothing else from the gateway's environment is,
including the OAuth secrets.

### Tools

By default the gateway exposes the agent-facing place tools. They are
built so the usual questions take one call, and every place comes back in
one compact shape with its **Rec score**: Beli's 0–10 prediction for you,
the number on the app's Recs page.

| Tool | For |
|---|---|
| `find_places` | "Good Japanese near Park Slope I haven't tried": an area (`near` as lat,lng plus `radius_mi`, or `neighborhood`/`city`) plus `cuisine`, `max_price`, `open_now`, `not_been`, sorted by score, distance or trending. Your Been and Want to Try places are marked. |
| `lookup_place` | "Is Lilia any good?": up to 5 name matches, with scores |
| `place_details` | One place: hours, open now, the all-members average score, website, phone, reservations |
| `get_list` | Your own or a friend's Been or Want to Try list (`person` can be a name), filtered by area and cuisine. Been places include the owner's own score. |
| `find_person` | Find a member when a name is ambiguous |
| `save_place`, `unsave_place` | Add to or remove from Want to Try |

The older tools, which each map to one endpoint (`search_places`,
`find_business`, `business_detail`, `get_been`, `get_want_to_try`,
`bookmark`, ...), are still there for stdio use. `BELI_MCP_TOOLS` can expose
them, or `rank_place` and the draft tools.
Because `BELI_ALLOW_WRITES=1` is set, any write you list takes effect as
soon as Claude calls it.

`upload_photo`, `delete_photo`, `login` and `logout` can never be exposed,
and the gateway refuses to start if you list them. `upload_photo` uploads
any local file path it is given, which on a server lets the caller read
files.

## 3. Run it

### Docker

```sh
docker build -f gateway/Dockerfile -t beli-mcp-gateway .
docker run -d --name beli-mcp --restart unless-stopped \
  -p 127.0.0.1:8088:8088 -v beli-mcp:/data --env-file beli.env \
  beli-mcp-gateway
```

The image sets the paths, `BELI_NO_BROWSER` and `BELI_ALLOW_WRITES`.
`beli.env` only needs the credentials, URLs and allowed emails.

### Without Docker

```sh
npm ci && npm run build           # repository root
python3 -m venv .venv && .venv/bin/pip install -r gateway/requirements.txt
BELI_MCP_UPSTREAM="node $PWD/packages/mcp-server/dist/cli.js" \
  .venv/bin/python gateway/beli_gateway.py
```

`BELI_MCP_UPSTREAM` is run as a single command with no arguments. If it
contains spaces, point it at a wrapper script instead.

## 4. Put it behind HTTPS, with a path allowlist

Expose the gateway through a reverse proxy or tunnel that terminates TLS,
for example Caddy, nginx or a Cloudflare Tunnel. Only forward these paths
and return 404 for everything else:

```
^/(mcp|authorize|token|google/callback|health|\.well-known/oauth-(authorization-server|protected-resource)(/.*)?)$
```

The gateway has no `/register` route anyway. The allowlist means nothing
else the MCP SDK might add later is reachable either.

Do not put an interactive login wall such as Cloudflare Access in front.
claude.ai's servers cannot get through it. The OAuth flow and the Google
sign-in are the gate.

## 5. Connect claude.ai

Settings → Connectors → Add custom connector:

- URL: `https://<your-host>/mcp`
- Advanced settings → OAuth Client ID: your `BELI_MCP_CLIENT_ID`. Leave the
  client secret blank.

Then sign in with an allowed Google account.

## Egress through a home exit node

Beli sees requests from wherever `beli-mcp` runs. If you would rather it saw
your home connection than a datacenter, run a second, userspace `tailscaled`
with an exit node at home and an HTTP proxy:

```sh
tailscaled --tun=userspace-networking --socket=/run/beli-egress/tailscaled.sock \
  --statedir=/var/lib/beli-egress --port=0 \
  --outbound-http-proxy-listen=127.0.0.1:1055
tailscale --socket=/run/beli-egress/tailscaled.sock set --exit-node=<home-node-ip>
```

Then set the following for the gateway:

```
HTTPS_PROXY=http://127.0.0.1:1055
NODE_USE_ENV_PROXY=1
BELI_MCP_EGRESS_SOCKET=/run/beli-egress/tailscaled.sock
BELI_MCP_EXIT_NODE=<home-node-ip>
```

That proxy does not fail closed. If the exit node is unset, it goes out
directly. So when these two variables are set, the gateway asks tailscaled
before every call and refuses unless that exit node is set and online.

## Tests

```sh
cd gateway
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt pytest pytest-asyncio
.venv/bin/python -m pytest -q
```

The tests are offline. They use `fake_upstream.py` as a stand-in for
`beli-mcp`, over real stdio.
