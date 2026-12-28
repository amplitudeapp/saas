export type DbCall = {
  table: string;
  op: 'select' | 'update' | 'upsert' | 'insert' | 'delete';
  payload?: unknown;
  filters: [string, unknown][];
};

type Result = { data: unknown; error: { message: string; code?: string } | null };

export function fakeDb(respond: (call: DbCall) => Result = () => ({ data: null, error: null })) {
  const calls: DbCall[] = [];

  function builder(table: string) {
    let call: DbCall | null = null;
    const start = (op: DbCall['op'], payload?: unknown) => {
      call = { table, op, payload, filters: [] };
      calls.push(call);
      return chain;
    };
    const resolve = () => Promise.resolve(respond(call!));
    const chain = {
      select: (cols?: string) => (call ? chain : start('select', cols)),
      update: (payload: unknown) => start('update', payload),
      upsert: (payload: unknown) => start('upsert', payload),
      insert: (payload: unknown) => start('insert', payload),
      delete: () => start('delete'),
      eq: (col: string, value: unknown) => {
        call!.filters.push([col, value]);
        return chain;
      },
      in: (col: string, value: unknown) => {
        call!.filters.push([col, value]);
        return chain;
      },
      single: resolve,
      maybeSingle: resolve,
      then: (onFulfilled: (r: Result) => unknown, onRejected?: (e: unknown) => unknown) =>
        resolve().then(onFulfilled, onRejected),
    };
    return chain;
  }

  return { db: { from: builder }, calls };
}
