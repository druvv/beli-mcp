"""Beli for claude.ai: a hosted, OAuth-gated front for the beli-mcp stdio server.

beli-mcp only speaks MCP over stdio and has no auth of its own, so it cannot
be a remote connector. This process is the part claude.ai talks to: it serves
Streamable HTTP on /mcp, is its own OAuth authorization server (one static
public client, pinned redirect URIs, no dynamic registration), and forwards
tool calls to beli-mcp over stdio. See README.md for setup.

Sign-in is Google, not a password. /authorize sends the browser to Google for
an OpenID `email` login; /google/callback exchanges Google's code for an ID
token and issues claude.ai its code only if the email is verified and in
BELI_MCP_ALLOWED_EMAILS. The ID token comes straight from Google's token
endpoint over TLS, so its claims are trusted without checking the signature
(OpenID Connect Core 3.1.3.7); aud and iss are still checked.

Only the tools in the allowlist are listed or callable. The default is reads
plus saving to Want to Try; BELI_MCP_TOOLS replaces it. Some tools can never
be exposed (NEVER): upload_photo uploads whatever local file path it is
given, which on a server is a file-read primitive, delete_photo is
destructive, and login/logout open a browser (the server logs in headlessly
from BELI_PHONE/BELI_PASSWORD instead).

Optionally, BELI_MCP_EGRESS_SOCKET and BELI_MCP_EXIT_NODE make every call
first check that a Tailscale node is routing through the given exit node,
for when Beli should see a home address rather than a datacenter one.

Each call spawns upstream fresh and talks to it over stdio. Upstream keeps
its Beli tokens in $BELI_HOME/session.json, so nothing is lost between
spawns. Calls are serialised, which also keeps upstream's politeness throttle
meaningful across them.
"""

import asyncio
import base64
import hashlib
import hmac
import json
import logging
import os
import secrets
import sys
import time
import urllib.parse
from pathlib import Path
from typing import Any

import httpx
from pydantic import AnyHttpUrl, AnyUrl

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.server.auth.provider import (
    AccessToken,
    AuthorizationCode,
    AuthorizationParams,
    RefreshToken,
    TokenError,
    construct_redirect_uri,
)
from mcp.server.auth.settings import AuthSettings, ClientRegistrationOptions
from mcp.server.fastmcp import FastMCP
from mcp.server.transport_security import TransportSecuritySettings
from mcp.shared.auth import OAuthClientInformationFull, OAuthToken
from mcp.types import CallToolResult, TextContent, Tool
from starlette.requests import Request
from starlette.responses import HTMLResponse, JSONResponse, RedirectResponse, Response

log = logging.getLogger("beli-mcp")

ACCESS_TTL = 3600
REFRESH_TTL = 90 * 86400
CODE_TTL = 300
LOGIN_TTL = 600
SCOPE = "beli"

GOOGLE_AUTH = "https://accounts.google.com/o/oauth2/v2/auth"
GOOGLE_TOKEN = "https://oauth2.googleapis.com/token"
GOOGLE_ISSUERS = ("https://accounts.google.com", "accounts.google.com")
USER_AGENT = "beli-mcp-gateway/1.0"

# Default allowlist: the agent-facing place tools (reads, plus saving to Want
# to Try). The older one-endpoint tools (search_places, business_detail,
# get_been, ...) still exist upstream and can be listed in BELI_MCP_TOOLS. With
# BELI_ALLOW_WRITES=1 upstream skips its own confirm step, so every write
# listed here takes effect immediately when called.
DEFAULT_TOOLS = frozenset({
    "find_places",
    "lookup_place",
    "place_details",
    "get_list",
    "find_person",
    "save_place",
    "unsave_place",
})

# Never exposed, whatever BELI_MCP_TOOLS says.
NEVER = frozenset({"upload_photo", "delete_photo", "login", "logout"})


def allowed_tools(spec: str | None) -> frozenset[str]:
    if not spec:
        return DEFAULT_TOOLS
    names = frozenset(n.strip() for n in spec.split(",") if n.strip())
    if bad := names & NEVER:
        sys.exit(f"beli-mcp: BELI_MCP_TOOLS may not include {', '.join(sorted(bad))}")
    return names


DEFAULT_INSTRUCTIONS = (
    "A Beli account (restaurant rankings). To find places, use find_places with an area "
    "(near as \"lat,lng\" from your own knowledge, or neighborhood/city) and filters such as "
    "cuisine, max_price, open_now and not_been; results are ranked by rec_score, Beli's 0-10 "
    "prediction of how much the user will like a place. For a named place use lookup_place, "
    "then place_details for hours and the all-members average score. get_list reads the "
    "user's or a friend's Been and Want to Try lists (person can be a name). save_place adds "
    "to Want to Try. Beli rate limits its unofficial API: prefer one well-filtered "
    "find_places call over many place_details calls.")

# Upstream needs its own Beli settings and nothing of ours (no OAuth secrets).
# The proxy variables are passed so Beli traffic can be routed via a proxy.
UPSTREAM_ENV = ("PATH", "HOME", "BELI_HOME", "BELI_PHONE", "BELI_PASSWORD",
                "BELI_ALLOW_WRITES", "BELI_NO_BROWSER", "BELI_MIN_INTERVAL_MS",
                "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS",
                "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY")


def env(name: str, default: str | None = None) -> str:
    value = os.environ.get(name, default)
    if value is None:
        sys.exit(f"beli-mcp: {name} is not set")
    return value


def sha(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def write_json(path: Path, data: Any) -> None:
    tmp = path.with_suffix(".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(data, f, indent=1)
    os.replace(tmp, path)


# --------------------------------------------------------------------------
# Google, as the identity provider
# --------------------------------------------------------------------------


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


class Google:
    """A Web OAuth client used only to learn who is signing in."""

    def __init__(self, client_id: str, client_secret: str, redirect_uri: str,
                 transport: httpx.AsyncBaseTransport | None = None):
        self.client_id = client_id
        self.client_secret = client_secret
        self.redirect_uri = redirect_uri
        self.transport = transport

    def auth_url(self, state: str, verifier: str, hint: str | None) -> str:
        q = {"client_id": self.client_id, "redirect_uri": self.redirect_uri,
             "response_type": "code", "scope": "openid email", "state": state,
             "code_challenge": b64url(hashlib.sha256(verifier.encode()).digest()),
             "code_challenge_method": "S256", "prompt": "select_account"}
        if hint:
            q["login_hint"] = hint
        return f"{GOOGLE_AUTH}?{urllib.parse.urlencode(q)}"

    async def email(self, code: str, verifier: str) -> str | None:
        """The verified email Google vouches for, or None."""
        async with httpx.AsyncClient(transport=self.transport, timeout=20,
                                     headers={"User-Agent": USER_AGENT}) as c:
            r = await c.post(GOOGLE_TOKEN, data={
                "code": code, "client_id": self.client_id, "client_secret": self.client_secret,
                "redirect_uri": self.redirect_uri, "grant_type": "authorization_code",
                "code_verifier": verifier})
        if r.status_code != 200:
            log.warning("google token exchange failed: %s", r.text[:200])
            return None
        payload = r.json()["id_token"].split(".")[1]
        claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
        if claims.get("aud") != self.client_id or claims.get("iss") not in GOOGLE_ISSUERS \
                or claims.get("exp", 0) < time.time() or claims.get("email_verified") is not True:
            log.warning("google id token rejected: aud/iss/exp/email_verified")
            return None
        return str(claims.get("email", "")).lower()


# --------------------------------------------------------------------------
# claude.ai -> this server, with Google for the login
# --------------------------------------------------------------------------


class Provider:
    """OAuthAuthorizationServerProvider for exactly one static public client."""

    def __init__(self, public_url: str, client_id: str, redirect_uris: list[str],
                 google: Google, allowed_emails: list[str], state_dir: Path):
        self.public_url = public_url.rstrip("/")
        self.google = google
        self.allowed = {e.strip().lower() for e in allowed_emails if e.strip()}
        self.client = OAuthClientInformationFull(
            client_id=client_id,
            client_secret=None,
            redirect_uris=[AnyUrl(u) for u in redirect_uris],
            token_endpoint_auth_method="none",
            grant_types=["authorization_code", "refresh_token"],
            response_types=["code"],
            scope=SCOPE,
            client_name="claude.ai",
        )
        self.token_file = state_dir / "tokens.json"
        self.tokens: dict[str, dict] = {}
        if self.token_file.exists():
            self.tokens = json.loads(self.token_file.read_text())
        # txn -> (expiry, claude.ai's params, PKCE verifier for the Google leg)
        self.pending: dict[str, tuple[float, AuthorizationParams, str]] = {}
        self.codes: dict[str, AuthorizationCode] = {}

    def _save(self) -> None:
        now = time.time()
        self.tokens = {k: v for k, v in self.tokens.items()
                       if not v.get("expires_at") or v["expires_at"] > now}
        write_json(self.token_file, self.tokens)

    async def get_client(self, client_id: str) -> OAuthClientInformationFull | None:
        return self.client if hmac.compare_digest(client_id, self.client.client_id) else None

    async def register_client(self, client_info: OAuthClientInformationFull) -> None:
        raise NotImplementedError("dynamic client registration is disabled")

    async def authorize(self, client: OAuthClientInformationFull, params: AuthorizationParams) -> str:
        now = time.time()
        self.pending = {k: v for k, v in self.pending.items() if v[0] > now}
        # /authorize is unauthenticated; do not let it grow memory without bound.
        while len(self.pending) >= 50:
            del self.pending[min(self.pending, key=lambda k: self.pending[k][0])]
        txn = secrets.token_urlsafe(24)
        verifier = secrets.token_urlsafe(48)
        self.pending[txn] = (now + LOGIN_TTL, params, verifier)
        hint = next(iter(self.allowed)) if len(self.allowed) == 1 else None
        return self.google.auth_url(txn, verifier, hint)

    async def complete(self, txn: str, code: str) -> str | None:
        """The redirect URL carrying a code, or None if Google's user is not allowed.

        The txn is spent either way: one Google round trip per /authorize."""
        entry = self.pending.pop(txn, None)
        if not entry or entry[0] < time.time():
            raise KeyError(txn)
        _, params, verifier = entry
        email = await self.google.email(code, verifier)
        if email is None or email not in self.allowed:
            log.warning("connector login refused for %s", email)
            return None
        log.info("connector authorized for %s", email)
        code = secrets.token_urlsafe(32)
        self.codes[code] = AuthorizationCode(
            code=code,
            scopes=params.scopes or [SCOPE],
            expires_at=time.time() + CODE_TTL,
            client_id=self.client.client_id,
            code_challenge=params.code_challenge,
            redirect_uri=params.redirect_uri,
            redirect_uri_provided_explicitly=params.redirect_uri_provided_explicitly,
            resource=params.resource,
        )
        return construct_redirect_uri(str(params.redirect_uri), code=code, state=params.state)

    async def load_authorization_code(self, client, authorization_code: str):
        return self.codes.get(authorization_code)

    def _issue(self, client_id: str, scopes: list[str], resource: str | None) -> OAuthToken:
        now = int(time.time())
        access = secrets.token_urlsafe(32)
        refresh = secrets.token_urlsafe(32)
        self.tokens[sha(access)] = {"kind": "access", "client_id": client_id, "scopes": scopes,
                                    "expires_at": now + ACCESS_TTL, "resource": resource}
        self.tokens[sha(refresh)] = {"kind": "refresh", "client_id": client_id, "scopes": scopes,
                                     "expires_at": now + REFRESH_TTL, "resource": resource}
        self._save()
        return OAuthToken(access_token=access, token_type="Bearer", expires_in=ACCESS_TTL,
                          refresh_token=refresh, scope=" ".join(scopes))

    async def exchange_authorization_code(self, client, authorization_code: AuthorizationCode) -> OAuthToken:
        if self.codes.pop(authorization_code.code, None) is None:
            raise TokenError("invalid_grant", "authorization code already used")
        return self._issue(client.client_id, authorization_code.scopes, authorization_code.resource)

    async def load_refresh_token(self, client, refresh_token: str) -> RefreshToken | None:
        rec = self.tokens.get(sha(refresh_token))
        if not rec or rec["kind"] != "refresh" or rec["client_id"] != client.client_id:
            return None
        return RefreshToken(token=refresh_token, client_id=rec["client_id"],
                            scopes=rec["scopes"], expires_at=rec["expires_at"])

    async def exchange_refresh_token(self, client, refresh_token: RefreshToken, scopes: list[str]) -> OAuthToken:
        rec = self.tokens.pop(sha(refresh_token.token), None)  # rotate
        if rec is None:
            raise TokenError("invalid_grant", "refresh token already used")
        return self._issue(client.client_id, scopes or refresh_token.scopes, rec.get("resource"))

    async def load_access_token(self, token: str) -> AccessToken | None:
        rec = self.tokens.get(sha(token))
        if not rec or rec["kind"] != "access" or rec["expires_at"] < time.time():
            return None
        return AccessToken(token=token, client_id=rec["client_id"], scopes=rec["scopes"],
                           expires_at=rec["expires_at"], resource=rec.get("resource"))

    async def revoke_token(self, token) -> None:
        self.tokens.pop(sha(token.token), None)
        self._save()


PAGE_HEADERS = {
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
}


# --------------------------------------------------------------------------
# this server -> upstream beli-mcp over stdio
# --------------------------------------------------------------------------


class Egress:
    """Refuses unless a tailscaled is routing through the expected exit node.

    Meant for a userspace tailscaled whose --outbound-http-proxy-listen proxy
    beli-mcp uses (HTTPS_PROXY), with an exit node set. That proxy does not
    fail closed: if the exit-node pref is ever reset (`tailscale login` with
    flags does it), it quietly goes out directly. So every call asks the
    LocalAPI first, and a missing or offline exit node is an error."""

    def __init__(self, socket: str, exit_ip: str, transport: httpx.AsyncBaseTransport | None = None):
        self.exit_ip = exit_ip
        self.transport = transport or httpx.AsyncHTTPTransport(uds=socket)

    async def problem(self) -> str | None:
        try:
            async with httpx.AsyncClient(transport=self.transport, timeout=5, trust_env=False) as c:
                r = await c.get("http://local-tailscaled.sock/localapi/v0/status",
                                headers={"Host": "local-tailscaled.sock"})
            st = r.json()
        except Exception as e:  # noqa: BLE001 -- any failure means "not safe"
            return f"egress node unreachable ({e.__class__.__name__})"
        if st.get("BackendState") != "Running":
            return f"egress node is {st.get('BackendState')}"
        exit_node = st.get("ExitNodeStatus") or {}
        ips = [ip.split("/")[0] for ip in exit_node.get("TailscaleIPs") or []]
        if self.exit_ip not in ips:
            return "egress node has no exit node set" if not exit_node else "egress node uses the wrong exit node"
        if not exit_node.get("Online"):
            return "exit node is offline"
        return None


class Upstream:
    def __init__(self, command: str, args: list[str] | None = None, egress: Egress | None = None,
                 allowed: frozenset[str] = DEFAULT_TOOLS):
        self.egress = egress
        self.allowed = allowed
        self.params = StdioServerParameters(
            command=command, args=args or [],
            env={k: os.environ[k] for k in UPSTREAM_ENV if k in os.environ})
        self.lock = asyncio.Lock()
        self._tools: list[Tool] | None = None

    async def _run(self, fn):
        async with self.lock:
            async with stdio_client(self.params) as (r, w), ClientSession(r, w) as session:
                await session.initialize()
                return await fn(session)

    async def tools(self) -> list[Tool]:
        if self._tools is None:
            listed = await self._run(lambda s: s.list_tools())
            self._tools = [t for t in listed.tools if t.name in self.allowed and t.name not in NEVER]
        return self._tools

    async def call(self, name: str, arguments: dict[str, Any]) -> CallToolResult:
        if name not in self.allowed or name in NEVER:
            return CallToolResult(content=[TextContent(type="text", text=f"Unknown tool: {name}")],
                                  isError=True)
        if self.egress and (problem := await self.egress.problem()):
            log.warning("refusing %s: %s", name, problem)
            return CallToolResult(content=[TextContent(type="text", text=(
                f"Not sent to Beli: {problem}. Beli is only reached through the configured exit "
                "node; check the egress tailscaled and that the exit node is online."))], isError=True)
        return await self._run(lambda s: s.call_tool(name, arguments))


class Gateway(FastMCP):
    """FastMCP whose tools are upstream's allowed ones instead of local functions."""

    def __init__(self, upstream: Upstream, **kw):
        self.upstream = upstream
        super().__init__(**kw)

    async def list_tools(self) -> list[Tool]:
        return await self.upstream.tools()

    async def call_tool(self, name: str, arguments: dict[str, Any]) -> CallToolResult:
        log.info("tool %s", name)
        return await self.upstream.call(name, arguments or {})


# --------------------------------------------------------------------------
# Server
# --------------------------------------------------------------------------


def build(provider: Provider, upstream: Upstream, public_url: str, host: str, port: int,
          instructions: str = DEFAULT_INSTRUCTIONS) -> FastMCP:
    hostname = urllib.parse.urlparse(public_url).hostname
    mcp = Gateway(
        upstream,
        name="Beli",
        instructions=instructions,
        host=host, port=port,
        streamable_http_path="/mcp",
        auth_server_provider=provider,
        auth=AuthSettings(
            issuer_url=AnyHttpUrl(public_url),
            resource_server_url=AnyHttpUrl(f"{public_url}/mcp"),
            client_registration_options=ClientRegistrationOptions(enabled=False, valid_scopes=[SCOPE]),
        ),
        transport_security=TransportSecuritySettings(
            enable_dns_rebinding_protection=True,
            allowed_hosts=[hostname, f"127.0.0.1:{port}", "127.0.0.1:*", "localhost:*"],
            allowed_origins=["https://claude.ai", "https://claude.com", public_url],
        ),
    )

    @mcp.custom_route("/health", methods=["GET"])
    async def health(request: Request) -> Response:
        return JSONResponse({"ok": True})

    @mcp.custom_route("/google/callback", methods=["GET"])
    async def google_callback(request: Request) -> Response:
        q = request.query_params
        if "code" not in q:
            return HTMLResponse("Google sign-in was cancelled. Start again from the app.", 400,
                                headers=PAGE_HEADERS)
        try:
            target = await provider.complete(q.get("state", ""), q["code"])
        except KeyError:
            return HTMLResponse("This sign-in link expired. Start again from the app.", 400,
                                headers=PAGE_HEADERS)
        if target is None:
            return HTMLResponse("That Google account is not allowed here.", 403, headers=PAGE_HEADERS)
        return RedirectResponse(target, 302, headers={"Cache-Control": "no-store"})

    return mcp


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    state_dir = Path(env("BELI_MCP_STATE_DIR", "/var/lib/beli-mcp"))
    public = env("BELI_MCP_PUBLIC_URL").rstrip("/")
    port = int(env("BELI_MCP_PORT", "8088"))
    google = Google(env("GOOGLE_CLIENT_ID"), env("GOOGLE_CLIENT_SECRET"), f"{public}/google/callback")
    provider = Provider(public, env("BELI_MCP_CLIENT_ID"),
                        [u for u in env("BELI_MCP_REDIRECT_URIS").split(",") if u],
                        google, env("BELI_MCP_ALLOWED_EMAILS").split(","), state_dir)
    socket, exit_node = os.environ.get("BELI_MCP_EGRESS_SOCKET"), os.environ.get("BELI_MCP_EXIT_NODE")
    if bool(socket) != bool(exit_node):
        sys.exit("beli-mcp: set both BELI_MCP_EGRESS_SOCKET and BELI_MCP_EXIT_NODE, or neither")
    upstream = Upstream(env("BELI_MCP_UPSTREAM", "beli-mcp"),
                        egress=Egress(socket, exit_node) if socket else None,
                        allowed=allowed_tools(os.environ.get("BELI_MCP_TOOLS")))
    build(provider, upstream, public, env("BELI_MCP_HOST", "127.0.0.1"), port,
          os.environ.get("BELI_MCP_INSTRUCTIONS") or DEFAULT_INSTRUCTIONS).run("streamable-http")


if __name__ == "__main__":
    main()
