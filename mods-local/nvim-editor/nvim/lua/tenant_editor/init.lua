-- tenant_editor: the part of the Herdr app's editor that runs inside Neovim.
--
-- The app starts one Neovim per space and gives it the TENANT_EDITOR_* environment. Without
-- $TENANT_EDITOR_STATE this plugin does nothing, so a person can load the config by hand.
--
--   state.lua    writes the state file that the app draws from
--   rpc.lua      runs the commands of the app
--   chrome.lua   turns off the bars of the grid that the app draws itself
--   footer.lua   the row of key hints that chrome.lua shows instead
--   copy.lua     copies a mouse selection to the clipboard
--   session.lua  keeps the open files of the space over a restart
--   scratch.lua  opens and autosaves the space's scratch page, and keeps Neovim alive on :q
--   marks.lua, pickr.lua, prompt.lua   the marks and the send keys; each may have setup(editor)
--
-- `User TenantEditorFeatures` fires after the app turned a feature on or off.
local M = {}
local api = vim.api

-- The switches of the shared key `editor.features`, with the defaults of _lib/editor/features.js.
-- `enabled` is the master switch: the others apply only while it is true.
local features = {
  enabled = false, column = true, chrome = true, tree = true, side = true, pickr = true, queue = true, lazyvim = true,
}

--- True when the switch `name` applies now.
function M.feature(name)
  return features.enabled and features[name] == true
end

--- Takes the switches in `given`; a missing or bad value keeps the switch as it is.
function M.set_features(given)
  for name in pairs(features) do
    if type(given[name]) == "boolean" then features[name] = given[name] end
  end
  require("tenant_editor.chrome").set(M.feature("chrome"))
  api.nvim_exec_autocmds("User", { pattern = "TenantEditorFeatures", modeline = false })
end

--- The text of a Lua or Vim error without the place in the code.
function M.reason(problem)
  return (tostring(problem):gsub("^.-:%d+: ", ""):gsub("^Vim:", ""))
end

--- A warning that fits in the command line: a longer one waits for a key (|hit-enter|), and then
--- Neovim answers no command of the app.
function M.warn(text)
  vim.notify(vim.fn.strcharpart((text:gsub("%s+", " ")), 0, math.max(vim.v.echospace, 30)), vim.log.levels.WARN)
end

--- Runs `fn`, which opens files; returns what pcall(fn) returns. A swap file that a crash left
--- stops Neovim with a question, also for a command of the app. Here the file opens instead, and a
--- warning names the way to the unsaved changes; the swap file stays.
function M.without_swap_question(fn)
  local left
  local id = api.nvim_create_autocmd("SwapExists", {
    callback = function(event)
      if vim.v.swapchoice ~= "" then return end -- the owner still runs: Neovim answered already
      vim.v.swapchoice = "e"
      left = vim.fs.basename(event.file)
    end,
  })
  local ok, result = pcall(fn)
  api.nvim_del_autocmd(id)
  if left then M.warn("Unsaved changes in a swap file, see :recover: " .. left) end
  return ok, result
end

-- A Neovim inside a terminal of the editor (a commit message, for example) inherits the environment.
-- It is not the editor of the space: it must not write the state file or the session.
local function inside_the_editor(key)
  return key ~= "" and vim.fs.basename(vim.env.NVIM or "") == key .. ".sock"
end

-- A module that fails stops neither the others nor the start of the editor.
local function start(name, ...)
  local ok, module = pcall(require, "tenant_editor." .. name)
  if ok and type(module) == "table" and module.setup then ok, module = pcall(module.setup, ...) end
  if not ok then
    vim.schedule(function() M.warn("tenant_editor." .. name .. " does not work: " .. M.reason(module)) end)
  end
end

function M.setup()
  if M.started then return end
  local file = vim.env.TENANT_EDITOR_STATE or ""
  -- The key is part of a file name, so a key of another form is no key.
  local key = (vim.env.TENANT_EDITOR_KEY or ""):match("^[%w_-]+$") or ""
  if file == "" or inside_the_editor(key) then return end
  M.started = true

  -- The editor terminal has no shell to resume a suspended Neovim client.
  vim.keymap.set({ "n", "x", "s", "o" }, "<C-z>", function()
    M.warn("Ctrl-Z is off. Use u in Normal mode to undo.")
    return "" -- Consume only Ctrl-Z, not a pending operator.
  end, { expr = true })

  start("state", vim.fn.fnamemodify(file, ":p"), key)
  start("rpc", M, key)
  start("chrome")
  start("session", M, key)
  start("scratch", M)
  for _, name in ipairs({ "marks", "pickr", "prompt" }) do start(name, M) end

  local ok, given = pcall(vim.json.decode, vim.env.TENANT_EDITOR_FEATURES or "")
  given = ok and type(given) == "table" and given or {}
  if given.copy_on_select ~= false then start("copy") end
  M.set_features(given)
end

return M
