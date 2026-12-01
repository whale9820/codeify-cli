# ACP registry entry

`codeify/` is the Codeify entry for the public [ACP agent registry](https://github.com/agentclientprotocol/registry), which JetBrains AI Assistant reads for its Agents list.

To submit or update it:

1. Release Codeify so `codeify-coding-agent@<version>` (with `--acp`) is on npm.
2. Set `version` and the `npx.package` version in `codeify/agent.json` to that release.
3. Fork `agentclientprotocol/registry`, copy `codeify/` into the fork root, and validate:
   `uv run --with jsonschema .github/workflows/build_registry.py`
4. Open a pull request. The registry refreshes listed versions from npm hourly after the entry is merged.
