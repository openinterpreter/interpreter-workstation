# Support

Use GitHub Discussions for usage and deployment questions and GitHub Issues for
reproducible defects. Search existing reports before opening a new one.

Security vulnerabilities must be reported privately as described in
`SECURITY.md`. Never post credentials, customer data, private documents, or
unredacted logs in a public issue.

The community project does not provide an SLA. Organizations that need a
supported deployment should define ownership for release qualification,
provider access, policy, endpoint management, and incident response.


## Recovering settings and chats after an upgrade

If Interpreter cannot open your profile, setup pauses. Close any other instances,
check free space and access to the settings folder, then choose **Try again**.
If you switched operating-system users, quit and reopen as the original user.
Avoid running as administrator, resetting the app or deleting either settings
folder.

Look for `config.json` in Electron's user data folder. Typical locations are
`%APPDATA%\interpreter` on Windows, `~/Library/Application Support/interpreter`
on macOS and `~/.config/interpreter` on Linux. A custom user data location
or `INTERPRETER_USER_DATA_DIR` can change this path.

* Before a settings version upgrade, Workstation saves selected preferences
  alongside the file as `config.json.pre-migration-v12` with a unique suffix
  if needed. Use the saved values to reapply preferences in Settings. Replacing
  the whole config with this partial snapshot would lose other settings.
* If both files exist, the active settings take priority and
  `~/.interpreter/config.json` stays in place. Interpreter leaves unreadable
  settings where it found them. If the file is damaged, quit Interpreter and
  preserve the original before restoring a known-good full backup. Keep both
  private because they may contain sign-in information.
* Older chat files remain under `~/.interpreter/conversations/`. Keep the
  entire runtime home, normally `~/.openinterpreter/` or `INTERPRETER_HOME`,
  including model settings in `config.toml` and runtime history. On Windows,
  `~` means `%USERPROFILE%`. The preference snapshot excludes chats and
  sign-in information.

If you see a settings version error after a downgrade, reopen the profile
with a compatible version. Never attach settings or chat files to public reports.
