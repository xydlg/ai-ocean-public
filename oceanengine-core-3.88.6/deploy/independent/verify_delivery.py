import os
from pathlib import Path
import re
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from handoff import core, official_identity


def checked_delivery(state, app, selected, principal, now):
    core.require(re.fullmatch(r"[a-f0-9]{64}", principal))
    core.require(not os.path.lexists(state / ".identity-pending"))
    grant = core.selected_grant(state, selected, app)
    core.ensure_settled(state, selected, grant)
    core.private_dir(state / ".delivery")
    projection = core.projection(grant, now)
    core.require(core.r.private_json(state / ".delivery/current.json") == projection)
    checked = core.r.private_json(state / ".checked")
    core.require(checked["selected"] == selected and 0 <= now - checked["checked_ms"] <= core.MAX_AGE)
    return grant, projection


def delivery(state, app, selected, principal, now):
    grant, projection = checked_delivery(state, app, selected, principal, now)
    return projection, core.identity_digest(selected, app, principal, grant)


def verify_candidate(state, app, selected, principal):
    marker = state / ".identity-pending"
    grant = core.selected_grant(state, selected, app)
    core.ensure_settled(state, selected, grant)
    pending = core.pending_identity(state, selected, app, principal, grant)
    core.require(pending["state"] == "pending")
    core.withdraw(state / ".delivery")
    candidate = core.projection(grant, core.r.milliseconds())
    try:
        verified = official_identity(app, candidate["access_token"])
        if verified != principal:
            raise ValueError("wrong_identity")
    except ValueError as error:
        if error.args == ("wrong_identity",):
            core.r.write_json(marker, pending | dict(state="blocked"))
        raise
    core.require(core.r.private_json(marker) == pending)
    now = core.r.milliseconds()
    core.confirm_identity(state, selected, app, principal, grant, verified, now)
    core.deliver(state, selected, app, principal, grant, now)
    return "verified"


def verify(tenant, env):
    core.require(tenant == env["OE_TENANT"] and tenant in core.TENANTS)
    app = core.require_application(tenant, env["OE_APP_ID"])
    state = Path(env["STATE_DIRECTORY"])
    core.require(state == Path("/var/lib/oe-auth-" + tenant))
    selected, principal = env["OE_SELECTED_GRANT"], env["OE_AUTHORIZED_PRINCIPAL"]
    core.require(selected == env["OE_VERIFIED_GRANT"] and re.fullmatch(r"[a-f0-9]{64}", principal))
    with core.locked(state, True):
        if not os.path.lexists(state / ".identity-pending"):
            grant, _ = checked_delivery(state, app, selected, principal, core.r.milliseconds())
            core.require(core.identity_matches(state, selected, app, principal, grant))
            return "unchanged"
    with core.locked(state, False):
        return verify_candidate(state, app, selected, principal)


if __name__ == "__main__":
    try:
        result = verify(sys.argv[1], os.environ)
        print(sys.argv[1], "delivery_identity", result)
    except Exception as exc:
        print("delivery_identity_failed", type(exc).__name__, file=sys.stderr)
        sys.exit(1)
