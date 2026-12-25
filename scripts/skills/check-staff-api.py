"""Read-only staff API parity check, run inside the target Hermes profile."""
import argparse
import json
from pathlib import Path
import runpy
import sys


def check(skill, api, client, expected, me, document):
    prop = client.property_id
    actual = set(me["allowedActions"][prop])
    result = {
        "writeToken": me["credentialType"] == "TOKEN" and me["propertyAccess"][prop] == "WRITE",
        "expectedCount": len(expected),
        "missing": sorted(expected - actual),
        "unexpected": sorted(actual - expected),
        "unsupported": [],
        "undocumented": [],
    }
    guide = (skill / "references/business.md").read_text(encoding="utf-8")
    for name in sorted(expected):
        if "`" + name + "`" not in guide:
            result["undocumented"].append(name)
        try:
            route = api.get("BUSINESS_ROUTES", {}).get(name)
            if route:
                if "post" not in document["paths"].get(route, {}):
                    result["unsupported"].append(name)
                continue
            schema = api["compact_schema"](document, name)
            # In-memory only. Do not create a preview or save an attempt.
            api["new_state"](client, name, {}, None, "command")
            if not schema["requestSchemas"] or not schema["confirmation"]["requestSchemas"]:
                result["unsupported"].append(name)
        except (api["ClientError"], KeyError, StopIteration):
            result["unsupported"].append(name)
    result["ok"] = result["writeToken"] and bool(expected) and not any(
        result[key] for key in ("missing", "unexpected", "unsupported", "undocumented")
    )
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("skill", type=Path)
    parser.add_argument("commands", nargs="+")
    args = parser.parse_args()
    api = runpy.run_path(str(args.skill / "scripts/greenpms.py"))
    try:
        client = api["Client"]()
        me = client.request("GET", "/api/v1/me")
        document = client.request("GET", "/api/v1/openapi.json")
        if not me["ok"] or not document["ok"]:
            raise ValueError()
        result = check(args.skill, api, client, set(args.commands), me["data"], document["data"])
    except (api["ClientError"], OSError, KeyError, TypeError, ValueError):
        result = {"ok": False, "error": "CHECK_UNAVAILABLE"}
    print(json.dumps(result))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
