// Vimscript literal strings take backslashes as-is and use two apostrophes for one.
function vimString(text) {
  return `'${text.replaceAll("'", "''")}'`;
}

// Keep the Lua source fixed. Pass test data as luaeval's second argument (_A).
export function luaEvalExpr(lua, arg = "") {
  return `luaeval(${vimString(lua)}, ${vimString(arg)})`;
}

export function feedKeysExpr(seq) {
  // 'mt' = remap + typed, as for real user keystrokes.
  return luaEvalExpr("vim.api.nvim_feedkeys(vim.api.nvim_replace_termcodes(_A, true, false, true), 'mt', false)", seq);
}
