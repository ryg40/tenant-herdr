-- Starts the plugin also when nothing else calls setup() (a plugin manager that loads this folder).
-- setup() runs one time, and does nothing in a Neovim that the app did not start.
require("tenant_editor").setup()
