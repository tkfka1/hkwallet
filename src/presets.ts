/** 저장한 CSV 양식(열 맞춤). settings 표에 JSON 하나로 둔다. Python `insights.py`의 양식 부분. */
import type { Ledger } from './ledger.ts';
import { LedgerError } from './money.ts';

export interface Preset {
  mapping: Record<string, string | boolean>;
  skip_rows: number;
  encoding: string | null;
  account: string | number | null;
}

const ALLOWED = ['date', 'payee', 'amount', 'outflow', 'inflow', 'memo', 'date_format', 'negate'];

async function load(L: Ledger): Promise<Record<string, Preset>> {
  await L.db.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const r = await L.get("SELECT value FROM settings WHERE key = 'csv_presets'");
  return r ? (JSON.parse(String(r.value)) as Record<string, Preset>) : {};
}

async function store(L: Ledger, p: Record<string, Preset>): Promise<void> {
  await L.run(
    "INSERT INTO settings(key, value) VALUES ('csv_presets', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    JSON.stringify(p),
  );
}

export async function listPresets(L: Ledger): Promise<({ name: string } & Preset)[]> {
  return Object.entries(await load(L))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, v]) => ({ name, ...v }));
}

export async function savePreset(
  L: Ledger,
  name: string,
  mapping: Record<string, unknown>,
  skipRows = 0,
  encoding?: string | null,
  account?: string | number | null,
) {
  const nm = (name ?? '').trim().slice(0, 40);
  if (!nm) throw new LedgerError('양식 이름을 넣어 주세요');
  if (!mapping.date) throw new LedgerError('날짜 열이 없는 양식은 저장할 수 없습니다');
  const all = await load(L);
  all[nm] = {
    mapping: Object.fromEntries(
      Object.entries(mapping).filter(([k, v]) => ALLOWED.includes(k) && v !== null && v !== undefined && v !== ''),
    ) as Preset['mapping'],
    skip_rows: Number(skipRows) || 0,
    encoding: encoding || null,
    account: account ?? null,
  };
  await store(L, all);
  return { name: nm, ...all[nm] };
}

export async function deletePreset(L: Ledger, name: string): Promise<boolean> {
  const all = await load(L);
  if (!(name in all)) return false;
  delete all[name];
  await store(L, all);
  return true;
}
