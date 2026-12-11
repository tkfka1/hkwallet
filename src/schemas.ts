import { z } from 'zod';

/** 도구 인자에 자주 쓰는 모양. 설명은 MCP 클라이언트(에이전트)가 읽는다. */
export const S = z.string();
export const NUM = z.union([z.string(), z.number()]);
export const AMOUNT = NUM.describe('원 단위 금액. 들어오면 +, 나가면 -');
export const DATE = z.string().describe('YYYY-MM-DD');
export const MONTH = z.string().describe('YYYY-MM. 생략하면 이번 달');
export const ACCOUNT = z.union([z.string().min(1), z.number().int()]).describe('계좌 이름 또는 id');
export const CATEGORY = z.union([z.string(), z.number().int()]).describe('분류 이름 또는 id');
export const INT = z.number().int();
export const limit = (max: number) => z.number().int().min(1).max(max);
