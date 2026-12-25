import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { empty, init } from ".";

interface SchemaCase {
  schema: z.ZodType;
  initialized: unknown;
  emptied: unknown;
}

function expectIndependent(original: unknown, copy: unknown): void {
  if (original === null || typeof original !== "object") return;
  expect(copy).not.toBe(original);
  for (const key of Object.keys(original)) {
    expectIndependent(
      (original as Record<string, unknown>)[key],
      (copy as Record<string, unknown>)[key],
    );
  }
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
    child.map((item) => ({ schema: z.array(item.schema), initialized: [], emptied: [] })),
    child.map((item) => ({
      schema: z.record(z.string(), item.schema),
      initialized: {},
      emptied: {},
    })),
    child.map((item) => ({
      schema: z.set(item.schema),
      initialized: new Set(),
      emptied: new Set(),
    })),
    child.map((item) => ({
      schema: z.map(z.string(), item.schema),
      initialized: new Map(),
      emptied: new Map(),
    })),
    fc.tuple(child, child).map(([left, right]) => ({
      schema: z.union([left.schema, right.schema]),
      initialized: left.initialized,
      emptied: left.emptied,
    })),
    fc.tuple(child, child).map(([left, right]) => ({
      schema: z.intersection(z.object({ left: left.schema }), z.object({ right: right.schema })),
      initialized: { left: left.initialized, right: right.initialized },
      emptied: { left: left.emptied, right: right.emptied },
    })),
    fc.array(child, { maxLength: 4 }).map((items) => {
      const [first, ...rest] = items;
      return {
        schema: first ? z.tuple([first.schema, ...rest.map((item) => item.schema)]) : z.tuple([]),
        initialized: items.map((item) => item.initialized),
        emptied: items.map((item) => item.emptied),
      };
    }),
    fc
      .dictionary(
        fc.string({ maxLength: 15 }).filter((key) => key !== "__proto__"),
        child,
        { maxKeys: 4 },
      )
      .map((shape) => ({
        schema: z.object(
          Object.fromEntries(Object.entries(shape).map(([key, item]) => [key, item.schema])),
        ),
        initialized: Object.fromEntries(
          Object.entries(shape).map(([key, item]) => [key, item.initialized]),
        ),
        emptied: Object.fromEntries(
          Object.entries(shape).map(([key, item]) => [key, item.emptied]),
        ),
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
        const snapshot = structuredClone(original);
        const schema = z.unknown().default(original);
        const first = generate(schema) as typeof original;
        const second = generate(schema) as typeof original;
        expect(first).toEqual(original);
        expect(second).toEqual(original);
        expect(first.payload).not.toBe(second.payload);
        expect(first.payload).not.toBe(original.payload);
        expectIndependent(original, first);
        expectIndependent(original, second);
        expectIndependent(first, second);
        if (Array.isArray(first.payload.nested)) {
          first.payload.nested.push("changed");
        } else if (first.payload.nested !== null && typeof first.payload.nested === "object") {
          Object.defineProperty(first.payload.nested, "", {
            value: Symbol("changed"),
            enumerable: true,
          });
        }
        expect(second).toEqual(snapshot);
        expect(original).toEqual(snapshot);
        first.payload.nested = "changed";
        expect(second.payload.nested).toEqual(value);
        expect(original.payload.nested).toEqual(value);
      }),
      { numRuns: 300, examples: [[{ "": { ["__proto__"]: 0 } }], [{ "": -0 }]] },
    );
  });
});

describe("generated schema boundaries", () => {
  it("keeps the first enum choice and discriminator branch", () => {
    fc.assert(
      fc.property(fc.uniqueArray(fc.string(), { minLength: 2, maxLength: 8 }), (values) => {
        const [first, ...rest] = values;
        const enumeration = z.enum([first!, ...rest]);
        expect(init(enumeration)).toBe(enumeration.options[0]);
        expect(enumeration.safeParse(init(enumeration)).success).toBe(true);
        const schema = z.discriminatedUnion(
          "kind",
          values.map((kind) => z.object({ kind: z.literal(kind), value: z.string() })),
        );
        expect(init(schema)).toEqual({ kind: first, value: "" });
        expect(empty(schema)).toEqual({ kind: first, value: null });
      }),
      { numRuns: 300 },
    );
  });

  it("applies transforms during init and keeps the input structure during empty", () => {
    fc.assert(
      fc.property(fc.string(), fc.integer(), (suffix, offset) => {
        expect(init(z.string().transform((value) => value + suffix))).toBe(suffix);
        expect(empty(z.string().transform((value) => value + suffix))).toBeNull();
        expect(init(z.number().transform((value) => value + offset))).toBe(offset);
      }),
      { numRuns: 300 },
    );
  });

  it.each([
    ["init", init],
    ["empty", empty],
  ] as const)("%s clones dates, regular expressions, maps and sets", (_name, generate) => {
    fc.assert(
      fc.property(
        fc.integer({ min: -1000000000, max: 1000000000 }),
        fc.string(),
        (timestamp, text) => {
          const key = { text };
          const original = {
            date: new Date(timestamp),
            regexp: /a+/gi,
            map: new Map([[key, { text }]]),
            set: new Set([{ text }]),
          };
          const schema = z.unknown().default(original);
          const first = generate(schema) as typeof original;
          const second = generate(schema) as typeof original;
          expect(first).toEqual(original);
          expect(second).toEqual(original);
          expect([...first.map.keys()][0]).not.toBe(key);
          const firstKey = [...first.map.keys()][0]!;
          firstKey.text = `${text}!`;
          first.map.get(firstKey)!.text = `${text}!`;
          [...first.set][0]!.text = `${text}!`;
          expect(key.text).toBe(text);
          expect([...original.map.values()][0]!.text).toBe(text);
          expect([...original.set][0]!.text).toBe(text);
          expect([...second.map.keys()][0]!.text).toBe(text);
          expect([...second.map.values()][0]!.text).toBe(text);
          expect([...second.set][0]!.text).toBe(text);
          first.date.setTime(timestamp + 1);
          first.map.clear();
          first.set.clear();
          first.regexp.lastIndex = 3;
          expect(second).toEqual(original);
          expect(second.date.getTime()).toBe(timestamp);
          expect(second.regexp.lastIndex).toBe(0);
        },
      ),
      { numRuns: 300 },
    );
  });
});
