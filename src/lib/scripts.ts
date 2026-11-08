// Mirrored by electron/ai/tools/shell-scripts.cjs; checked together in check:apitools.
export const SCRIPT_EXTENSIONS = ['.ps1', '.psm1', '.bat', '.cmd', '.py', '.pyw', '.js', '.mjs', '.cjs', '.ts', '.vbs', '.wsf', '.sh'];
export function isScript(file: string): boolean {
  const name = file.replace(/^[A-Za-z]:/, '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';
  const dot = name.lastIndexOf('.');
  return dot > 0 && SCRIPT_EXTENSIONS.includes(name.slice(dot).toLowerCase());
}

type ScriptCard = { path: string; text: string; bytes: number; lines: number | null; cut: boolean; binary?: boolean };
export function isScriptCard(value: unknown): value is ScriptCard {
  if (!value || typeof value !== 'object') return false;
  const s = value as Record<string, unknown>;
  return typeof s.path === 'string' && typeof s.text === 'string'
    && typeof s.bytes === 'number' && Number.isFinite(s.bytes) && s.bytes >= 0
    && (s.lines === null || (typeof s.lines === 'number' && Number.isInteger(s.lines) && s.lines >= 0))
    && typeof s.cut === 'boolean' && (s.binary === undefined || typeof s.binary === 'boolean');
}
