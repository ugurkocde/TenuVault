// Retain the modal-only command for existing PRs and their screenshot directory.
process.argv.push("--modal-only")
await import("./mcp-shots.mjs")
