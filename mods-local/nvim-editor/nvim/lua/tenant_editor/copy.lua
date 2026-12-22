-- copy.lua: copy on select. When the mouse button goes up over a selection, the text goes to the
-- clipboard, as in the panes of the app. The selection stays, and `y` works as before.
local M = {}
local fn = vim.fn

--- Copies the selection that is on the screen now.
function M.copy()
  local mode = fn.mode()
  if not mode:find("^[vV\22]") then return end
  local lines = fn.getregion(fn.getpos("v"), fn.getpos("."), { type = mode })
  if not table.concat(lines):find("%S") then return end -- never replace the clipboard with blanks
  if fn["provider#clipboard#Executable"]() ~= "" then return fn.setreg("+", lines, mode) end
  -- No clipboard program on this computer: ask the terminal (OSC 52).
  require("vim.ui.clipboard.osc52").copy("+")(lines)
end

function M.setup()
  -- A double, triple or quadruple click selects too, and its release has its own name.
  for _, clicks in ipairs({ "", "2-", "3-", "4-" }) do
    local release = ("<%sLeftRelease>"):format(clicks)
    -- <Cmd> runs before the next key, so a fast key cannot change the selection first.
    vim.keymap.set("x", release, release .. "<Cmd>lua require('tenant_editor.copy').copy()<CR>",
      { silent = true, desc = "Copy the mouse selection" })
  end
end

return M
