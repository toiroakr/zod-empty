import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { empty, init } from ".";

interface SchemaCase {
  schema: z.ZodType;
  initialized: unknown;
  emptied: unknown;
}

const primitive: fc.Arbitrary<SchemaCase> = fc.oneof(
  fc.constant({ schema: z.string(), initialized: "", emptied: null }),
  fc.constant({ schema: z.number(), initialized: 0, emptied: null }),
  fc.constant({ schema: z.boolean(), initialized: false, emptied: null }),
  fc.oneof(fc.string(), fc.integer(), fc.boolean()).map((value) => ({
    schema: z.literal(value),
    initialized: value,
    emptied: value,
  })),
);

const schemaCase: (depth: number) => fc.Arbitrary<SchemaCase> = fc.memo<SchemaCase>((depth) => {
  if (depth <= 1) return primitive;
  const child = schemaCase(depth - 1);
  return fc.oneof(
    primitive,
    fc.array(child, { maxLength: 4 }).map((items) => {
      const [first, ...rest] = items;
      return {
        schema: first ? z.tuple([first.schema, ...rest.map((item) => item.schema)]) : z.tuple([]),
        initialized: items.map((item) => item.initialized),
        emptied: items.map((item) => item.emptied),
      };
    }),
    fc.dictionary(fc.string({ maxLength: 15 }), child, { maxKeys: 4 }).map((shape) => ({
      schema: z.object(
        Object.fromEntries(Object.entries(shape).map(([key, item]) => [key, item.schema])),
      ),
      initialized: Object.fromEntries(
        Object.entries(shape).map(([key, item]) => [key, item.initialized]),
      ),
      emptied: Object.fromEntries(Object.entries(shape).map(([key, item]) => [key, item.emptied])),
    })),
    fc
      .tuple(child, fc.constantFrom("optional", "nullable", "readonly", "lazy"))
      .map(([item, wrapper]) => ({
        schema: wrapper === "lazy" ? z.lazy(() => item.schema) : item.schema[wrapper](),
        initialized: wrapper === "nullable" ? null : item.initialized,
        emptied: item.emptied,
      })),
  );
});

describe("generated schema properties", () => {
  it("initializes nested schemas to their expected values and valid Zod output", () => {
    fc.assert(
      fc.property(schemaCase(4), ({ schema, initialized }) => {
        const result = init(schema);
        expect(result).toEqual(initialized);
        expect(schema.safeParse(result).success).toBe(true);
      }),
      { numRuns: 300 },
    );
  });

  it("preserves nested structure and literals when producing empty values", () => {
    fc.assert(
      fc.property(schemaCase(4), ({ schema, emptied }) => {
        expect(empty(schema)).toEqual(emptied);
      }),
      { numRuns: 300 },
    );
  });

  it.each([
    ["init", init],
    ["empty", empty],
  ] as const)("%s clones nested defaults independently on every call", (_name, generate) => {
    fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        const original = { payload: { nested: value } };
        const schema = z.unknown().default(original);
        const first = generate(schema) as typeof original;
        const second = generate(schema) as typeof original;
        expect(first).toEqual(original);
        expect(second).toEqual(original);
        expect(first.payload).not.toBe(second.payload);
        expect(first.payload).not.toBe(original.payload);
        first.payload.nested = "changed";
        expect(second.payload.nested).toEqual(value);
        expect(original.payload.nested).toEqual(value);
      }),
      { numRuns: 300, examples: [[{ "": { ["__proto__"]: 0 } }]] },
    );
  });
});
