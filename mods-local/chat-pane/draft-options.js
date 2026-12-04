// Draft model and thinking/effort options for Desktop Chat (ticket 497).
// No import from "gpui-kit", "gpui-base", or "herdr", so Node tests run it directly.

export const PI_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
export const CLAUDE_MODELS = ["fable", "opus", "sonnet", "haiku"];
export const CLAUDE_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];
export const MAX_MODEL_ID_LENGTH = 200;
export const MAX_PROFILE_MODELS = 200;
const MAX_PROFILE_SCAN = 2000;
// Control characters, white space, and the glob characters of a Pi model pattern: `enabledModels` can hold a
// pattern such as `*sonnet*`, which `--model` does not take, so the picker offers concrete IDs only.
const INVALID_MODEL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f\s*?[\]{}!,]/;

export function isValidModelId(value) {
  return typeof value === "string"
    && value.length >= 1
    && value.length <= MAX_MODEL_ID_LENGTH
    && !value.startsWith("-")
    && !INVALID_MODEL_CHAR_RE.test(value);
}

export function isRelativePathCommand(cmd) {
  // A drive path (`C:/tools/pi.cmd`) is absolute on its machine: the reader there decides.
  return typeof cmd === "string" && cmd.includes("/") && !cmd.startsWith("/") && !cmd.startsWith("~")
    && !/^[A-Za-z]:[\\/]/.test(cmd);
}

// Read-only Python helper run via `python3 -I -c <script> <run[0]>` on the agent's machine
// (local or remote). Resolves the Pi profile folder in order:
// 1. `PI_CODING_AGENT_DIR` line in the resolved launcher of `run[0]`
// 2. `PI_CODING_AGENT_DIR` in the process environment
// 3. `~/.pi/agent`
// Returns `{}` when `run[0]` is a relative path (contains `/` without leading `/` or `~`),
// or when `settings.json` is not a regular file or exceeds 256 KiB.
// Never writes files and never executes any launcher.
export const PI_PROFILE_READER_SCRIPT = `import json, os, re, shutil, stat, sys
from pathlib import Path

LINE_RE = re.compile(r'^\\s*(?:export\\s+)?PI_CODING_AGENT_DIR\\s*=\\s*(.+?)\\s*$')
MAX_SETTINGS_BYTES = 262144

def is_relative_path_cmd(cmd):
    return bool(cmd) and '/' in cmd and not os.path.isabs(cmd) and not cmd.startswith('~') and not re.match(r'^[A-Za-z]:[\\\\/]', cmd)

def read_regular_file(path, max_bytes, reject_larger=False):
    try:
        st = os.stat(path)
    except OSError:
        return None
    if not stat.S_ISREG(st.st_mode):
        return None
    if reject_larger and st.st_size > max_bytes:
        return None
    flags = os.O_RDONLY | getattr(os, 'O_NONBLOCK', 0)
    try:
        fd = os.open(path, flags)
    except OSError:
        return None
    try:
        fst = os.fstat(fd)
        if not stat.S_ISREG(fst.st_mode):
            return None
        if reject_larger and fst.st_size > max_bytes:
            return None
        with os.fdopen(fd, 'rb') as f:
            fd = -1
            raw = f.read(max_bytes + 1 if reject_larger else max_bytes)
    except OSError:
        return None
    finally:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass
    if reject_larger and len(raw) > max_bytes:
        return None
    return raw

def find_launcher(cmd):
    if not cmd:
        return None
    if '/' in cmd:
        if is_relative_path_cmd(cmd):
            return None
        expanded = os.path.expanduser(cmd)
        if not os.path.isabs(expanded):
            return None
        p = Path(expanded)
        return p.resolve() if os.path.isfile(p) else None
    found = shutil.which(cmd)
    if found:
        p = Path(found).resolve()
        if os.path.isfile(p):
            return p
    for extra in (Path.home() / '.local' / 'bin', Path.home() / 'bin'):
        cand = extra / cmd
        if os.path.isfile(cand):
            return cand.resolve()
    return None

def parse_assignment(rhs):
    rhs = rhs.strip()
    if not rhs:
        return None
    quoted = None
    if rhs[0] in ("'", '"'):
        q = rhs[0]
        quoted = q
        end = rhs.find(q, 1)
        if end < 0:
            return None
        val = rhs[1:end]
    else:
        val = re.split(r'[\\s#;]', rhs, maxsplit=1)[0]
    if quoted != "'":
        home = str(Path.home())
        val = val.replace('\${HOME}', home).replace('$HOME', home)
        if '$' in val or '\`' in val:
            return None
        val = os.path.expanduser(val)
    return val.strip() or None

def dir_from_launcher(path):
    if not path:
        return None
    raw = read_regular_file(path, 65536, reject_larger=False)
    if raw is None or b'\\x00' in raw:
        return None
    text = raw.decode('utf-8', errors='replace')
    for line in text.splitlines():
        if line.lstrip().startswith('#'):
            continue
        m = LINE_RE.match(line)
        if not m:
            continue
        val = parse_assignment(m.group(1))
        if val:
            return Path(val)
    return None

def resolve_profile_dir(cmd):
    # A relative folder depends on the folder that the agent starts in, which the reader does not know: no guess.
    found = dir_from_launcher(find_launcher(cmd))
    if found:
        return found if os.path.isabs(str(found)) else None
    env_dir = os.environ.get('PI_CODING_AGENT_DIR', '').strip()
    if env_dir:
        env_path = os.path.expanduser(env_dir)
        return Path(env_path) if os.path.isabs(env_path) else None
    return Path.home() / '.pi' / 'agent'

def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else ''
    if is_relative_path_cmd(cmd) or (cmd.startswith('~') and '/' in cmd and not os.path.isabs(os.path.expanduser(cmd))):
        print('{}')
        return
    profile_dir = resolve_profile_dir(cmd)
    if profile_dir is None:
        print('{}')
        return
    settings_path = profile_dir / 'settings.json'
    raw = read_regular_file(settings_path, MAX_SETTINGS_BYTES, reject_larger=True)
    if raw is None:
        print('{}')
        return
    try:
        data = json.loads(raw.decode('utf-8'))
    except (UnicodeDecodeError, ValueError):
        print('{}')
        return
    if not isinstance(data, dict):
        print('{}')
        return
    out = {
        'defaultProvider': data.get('defaultProvider') if isinstance(data.get('defaultProvider'), str) else None,
        'defaultModel': data.get('defaultModel') if isinstance(data.get('defaultModel'), str) else None,
        'defaultThinkingLevel': data.get('defaultThinkingLevel') if isinstance(data.get('defaultThinkingLevel'), str) else None,
        'enabledModels': [m for m in data.get('enabledModels', []) if isinstance(m, str)] if isinstance(data.get('enabledModels'), list) else [],
    }
    print(json.dumps(out))

main()
`;

/**
 * Normalizes a Pi profile settings payload (object or JSON string) into:
 * - `models`: up to 200 deduplicated valid `enabledModels`, with the profile default placed first when present.
 * - `defaultModel`: valid `<defaultProvider>/<defaultModel>` (or `defaultModel` alone), or null.
 * - `defaultThinking`: valid Pi thinking level from `PI_THINKING_LEVELS`, or null.
 */
export function parsePiProfile(raw) {
  let data = raw;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      data = null;
    }
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { models: [], defaultModel: null, defaultThinking: null };
  }
  const provider = isValidModelId(data.defaultProvider) ? data.defaultProvider : null;
  const model = isValidModelId(data.defaultModel) ? data.defaultModel : null;
  const combinedDefault = provider && model
    ? (model.startsWith(`${provider}/`) ? model : `${provider}/${model}`)
    : model;
  const defaultModel = isValidModelId(combinedDefault) ? combinedDefault : null;
  const defaultThinking = typeof data.defaultThinkingLevel === "string"
    && PI_THINKING_LEVELS.includes(data.defaultThinkingLevel)
    ? data.defaultThinkingLevel
    : null;

  const seen = new Set();
  const models = [];
  if (Array.isArray(data.enabledModels)) {
    for (const entry of data.enabledModels) {
      if (seen.size >= MAX_PROFILE_SCAN) break;
      if (isValidModelId(entry) && !seen.has(entry)) {
        seen.add(entry);
        models.push(entry);
      }
    }
  }

  // The default moves to the front before the cut, so a default beyond the cap stays in the list.
  if (defaultModel && models.length > 1) {
    let idx = models.indexOf(defaultModel);
    if (idx < 0 && !provider && model) {
      idx = models.findIndex((m) => m.endsWith(`/${model}`));
    }
    if (idx > 0) {
      const [first] = models.splice(idx, 1);
      models.unshift(first);
    }
  }

  return { models: models.slice(0, MAX_PROFILE_MODELS), defaultModel, defaultThinking };
}

/**
 * Returns the model and secondary (thinking or effort) picker definitions for a draft of `kind`.
 */
export function draftOptionLists(kind, piProfile = null) {
  if (kind === "pi") {
    const rawModels = Array.isArray(piProfile?.models) ? piProfile.models : [];
    const models = rawModels.filter(isValidModelId).slice(0, MAX_PROFILE_MODELS);
    const defaultModel = isValidModelId(piProfile?.defaultModel) ? piProfile.defaultModel : null;
    const defaultThinking = typeof piProfile?.defaultThinking === "string"
      && PI_THINKING_LEVELS.includes(piProfile.defaultThinking)
      ? piProfile.defaultThinking
      : null;
    return {
      model: {
        id: "model",
        label: "Model",
        flag: "--model",
        defaultHint: defaultModel,
        items: [
          { value: null, label: "Default", hint: defaultModel },
          ...models.map((m) => ({ value: m, label: m, hint: null })),
        ],
      },
      secondary: {
        id: "thinking",
        key: "thinking",
        label: "Thinking",
        flag: "--thinking",
        defaultHint: defaultThinking,
        items: [
          { value: null, label: "Default", hint: defaultThinking },
          ...PI_THINKING_LEVELS.map((level) => ({ value: level, label: level, hint: null })),
        ],
      },
    };
  }
  if (kind === "claude") {
    return {
      model: {
        id: "model",
        label: "Model",
        flag: "--model",
        defaultHint: null,
        items: [
          { value: null, label: "Default", hint: null },
          ...CLAUDE_MODELS.map((m) => ({ value: m, label: m, hint: null })),
        ],
      },
      secondary: {
        id: "effort",
        key: "effort",
        label: "Effort",
        flag: "--effort",
        defaultHint: null,
        items: [
          { value: null, label: "Default", hint: null },
          ...CLAUDE_EFFORT_LEVELS.map((level) => ({ value: level, label: level, hint: null })),
        ],
      },
    };
  }
  return null;
}
