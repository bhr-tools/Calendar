# Calendar

CalDAV server and web calendar (Go + SQLite + vanilla JS) on the shared kit (`vendor/github.com/bhr-tools/kit`).

Read `~/Dev/bhr-tools/Kit/CONVENTIONS.md` before changing the interface; a fix here is checked in the other apps.

- Go tests: `nix shell nixpkgs#go -c go test ./...`
- JS tests: `nix shell nixpkgs#nodejs -c node --import ./vendor/github.com/bhr-tools/kit/web/node/register.mjs --test "tests/js/*.test.mjs"`
- e2e: `nix shell nixpkgs#go -c tests/e2e/run.sh` (browser clock frozen on Mon 26 Oct 2026)
- Screenshots: `APP=Calendar SCRIPT=shots-calendar.py ~/Dev/bhr-tools/Kit/tools/run.sh <rev|WORK> <port> <dir>`
