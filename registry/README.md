# ACP registry entry

`codeify/` is the Codeify entry for the public [ACP agent registry](https://github.com/agentclientprotocol/registry), which JetBrains AI Assistant reads for its Agents list. It installs the standalone binaries attached to each GitHub release.

To update it for a new release:

1. Run `node registry/update-agent.mjs <version>` after the release's GitHub assets are published. It rewrites the version, archive URLs, and SHA-256 checksums.
2. Copy `codeify/` into a fork of `agentclientprotocol/registry` and open a pull request.
