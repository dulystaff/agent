// The command Claude Code runs for each hook event. It has no static import, so a module that fails to load (a broken checkout, a missing
// install, a Node too old) is caught here like any other failure: nothing printed, exit 0. The hook never slows or steers a session.
try {
  (await import('./hook.ts')).main();
} catch {
  // nothing reaches the session
}
process.exit(0);
export {}; // a module, for the top-level await; it imports nothing
