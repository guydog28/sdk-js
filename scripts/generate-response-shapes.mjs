#!/usr/bin/env node
/**
 * Writes src/response-shapes.ts: what the vendored OpenAPI contract requires of
 * every Context operation response, reduced to the parts a client can check
 * without a schema engine.
 *
 * A 200 whose body is missing a member the contract requires, at any depth, is
 * a failure. The client checks that inside the call, before the response cache
 * files it, so the checks have to come from the contract itself rather than
 * from a hand-kept list that drifts. For each operation the file holds the
 * response schema reduced to: the members it requires, the members and
 * collections that carry requirements of their own, their JSON kinds, and
 * whether a value may be null. Descriptions, formats, and enum values are
 * dropped. A union keeps the permitted kinds and constraints shared by its
 * object or array branches.
 *
 * Run via: node scripts/generate-response-shapes.mjs
 *
 * Called with generate-spec-version.mjs at the head of the `build`, `test` and
 * `typecheck` scripts. The file is written only when its bytes change, for the
 * reason given in generate-spec-version.mjs.
 *
 * @module
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const here = dirname(fileURLToPath(import.meta.url));
const clientDir = resolve(here, '..');

/** Prefix every Context operation path starts with in the contract. */
const CONTEXT_BASE = '/v1/ctx/{ctxId}/{version}/';

/**
 * Reduce a schema to the presence and kind requirements a response must
 * satisfy.
 *
 * Builds one table entry per named schema so a recursive schema terminates and
 * a schema shared by many operations is stored once.
 */
class ShapeCompiler {
    /** @param {Record<string, any>} schemas - `components.schemas` */
    constructor(schemas) {
        this.schemas = schemas;
        /** @type {Map<string, object | null>} */
        this.defs = new Map();
        /** Names being compiled, to stop a recursive schema at its own ref. */
        this.compiling = new Set();
    }

    /**
     * Compile a schema or `$ref` into a shape.
     *
     * @param {any} schema - A schema object, possibly a `$ref`.
     * @returns {object | string | null} A shape, the name of a compiled shape,
     *   or null when the schema asks nothing a client can check.
     */
    compile(schema) {
        if (schema === null || typeof schema !== 'object') return null;
        if (typeof schema.$ref === 'string') return this.reference(schema.$ref);
        return this.inline(schema);
    }

    /** @param {string} ref - A `#/components/schemas/Name` pointer. */
    reference(ref) {
        const name = ref.split('/').pop();
        if (!this.schemas[name]) throw new Error(`unresolved $ref ${ref}`);
        if (!this.defs.has(name) && !this.compiling.has(name)) {
            this.compiling.add(name);
            const shape = this.inline(this.schemas[name]);
            this.compiling.delete(name);
            this.defs.set(name, shape);
        }
        // A name still being compiled is a recursive reference; it resolves to
        // the finished shape by the time anything is validated.
        return this.defs.get(name) === null ? null : name;
    }

    /** @param {any} schema - A schema object with no `$ref` of its own. */
    inline(schema) {
        let nullable = isNullable(schema);
        const parts = [];
        if (Array.isArray(schema.allOf)) {
            for (const branch of schema.allOf) {
                parts.push(this.resolvedParts(branch));
            }
        }
        const union = schema.anyOf ?? schema.oneOf;
        if (Array.isArray(union)) {
            const branches = union.filter((branch) => !isNullType(branch));
            if (branches.length === 1 && branches.length < union.length) {
                // `X | null`: the non-null branches describe the value.
                return this.nullableOf(branches[0]);
            }
            const resolved = branches.map((branch) =>
                this.resolvedParts(branch),
            );
            nullable ||=
                branches.length < union.length ||
                resolved.some((branch) => branch.nullable);
            parts.push({
                kind: unionKind(resolved),
                ...this.commonObjectParts(resolved),
                items: this.commonArrayItems(resolved),
            });
        }
        parts.push(this.ownParts(schema));
        return this.merge(parts, nullable);
    }

    /**
     * The shape of `X | null`.
     *
     * @param {any} branch - The non-null branch.
     */
    nullableOf(branch) {
        const inner = this.compile(branch);
        if (inner === null) return { nullable: true };
        // A reference stays a reference; nullability is carried beside it.
        if (typeof inner === 'string') return { ref: inner, nullable: true };
        return { ...inner, nullable: true };
    }

    /** Member name and value constraints shared by the object branches. */
    commonObjectParts(branches) {
        const [first, ...rest] = branches;
        if (!first || branches.some((branch) => branch.kind !== 'object')) {
            return {};
        }
        const required = first.required.filter((name) =>
            rest.every((branch) => branch.required.includes(name)),
        );
        const properties = {};
        for (const [name, shape] of Object.entries(first.properties)) {
            if (
                !rest.every((branch) => Object.hasOwn(branch.properties, name))
            ) {
                continue;
            }
            const shared = this.sharedMember([
                shape,
                ...rest.map((branch) => branch.properties[name]),
            ]);
            if (shared) properties[name] = shared;
        }
        return { required, properties };
    }

    /** Keep item constraints only if every branch that admits arrays has them. */
    commonArrayItems(branches) {
        const arrays = branches.filter(
            ({ kind }) =>
                kind === undefined ||
                kind === 'array' ||
                (Array.isArray(kind) && kind.includes('array')),
        );
        if (
            arrays.length === 0 ||
            arrays.some(({ items }) => items === undefined)
        ) {
            return undefined;
        }
        return this.sharedMember(arrays.map(({ items }) => items)) ?? undefined;
    }

    /** Keep an identical shape whole. Differing definitions share only kinds. */
    sharedMember(members) {
        const [first, ...rest] = members;
        const signature = JSON.stringify(first);
        if (rest.every((member) => JSON.stringify(member) === signature)) {
            return first;
        }
        const resolved = members.map((member) => {
            const shape =
                typeof member === 'string' ? this.defs.get(member) : member;
            if (!shape?.ref) return shape;
            return { ...this.defs.get(shape.ref), nullable: shape.nullable };
        });
        if (resolved.some((member) => !member)) return null;
        const kind = unionKind(resolved);
        const nullable = resolved.some((member) => member.nullable);
        if (kind === undefined && !nullable) return null;
        return nullable ? { kind, nullable: true } : { kind };
    }

    /** A schema's own requirements, with `$ref` and `allOf` followed. */
    resolvedParts(schema) {
        if (typeof schema?.$ref === 'string') {
            const name = schema.$ref.split('/').pop();
            return this.partsOf(this.schemas[name]);
        }
        return this.partsOf(schema);
    }

    /** The own requirements of a schema, flattened through `allOf`. */
    partsOf(schema) {
        const parts = [];
        for (const branch of schema?.allOf ?? []) {
            parts.push(this.resolvedParts(branch));
        }
        parts.push(this.ownParts(schema));
        return this.merge(parts, isNullable(schema), true);
    }

    /** The requirements a schema states directly. */
    ownParts(schema) {
        const out = {
            kind: declaredKind(schema),
            required: [],
            properties: {},
        };
        if (hasType(schema, 'object') || schema.properties) {
            out.kind ??= 'object';
            out.required = Array.isArray(schema.required)
                ? [...schema.required]
                : [];
            for (const [name, child] of Object.entries(
                schema.properties ?? {},
            )) {
                const compiled = this.compile(child);
                if (compiled !== null) out.properties[name] = compiled;
            }
            if (
                schema.additionalProperties &&
                typeof schema.additionalProperties === 'object'
            ) {
                const values = this.compile(schema.additionalProperties);
                if (values !== null) out.values = values;
            }
        }
        if (hasType(schema, 'array') && schema.items) {
            const items = this.compile(schema.items);
            if (items !== null) out.items = items;
        }
        return out;
    }

    /**
     * Fold parts into one shape, or null when nothing is left to check.
     *
     * @param {any[]} parts - Shapes in the internal `kind`/`required` form.
     * @param {boolean} nullable - Whether null is a legal value.
     * @param {boolean} [raw] - Return the internal form instead of a shape.
     */
    merge(parts, nullable, raw = false) {
        const merged = { kind: undefined, required: [], properties: {} };
        for (const part of parts) {
            merged.kind ??= part.kind;
            for (const name of part.required ?? []) {
                if (!merged.required.includes(name)) merged.required.push(name);
            }
            for (const [name, child] of Object.entries(part.properties ?? {})) {
                merged.properties[name] = child;
            }
            if (part.items) merged.items = part.items;
            if (part.values) merged.values = part.values;
        }
        if (raw) return { ...merged, nullable };
        return toShape(merged, nullable);
    }
}

/**
 * Convert the internal form to the emitted shape, dropping empty parts.
 *
 * @param {any} merged - The merged internal form.
 * @param {boolean} nullable - Whether null is a legal value.
 * @returns {object | null} The shape, or null when it checks nothing.
 */
function toShape(merged, nullable) {
    const shape = {};
    const required = merged.required.slice().sort();
    const properties = sortedEntries(merged.properties);
    if (merged.kind !== undefined) shape.kind = merged.kind;
    if (required.length > 0) shape.required = required;
    if (properties.length > 0) {
        shape.properties = Object.fromEntries(properties);
    }
    if (merged.items !== undefined) shape.items = merged.items;
    if (merged.values !== undefined) shape.values = merged.values;
    if (nullable) shape.nullable = true;
    return Object.keys(shape).length === 0 ? null : shape;
}

/** @param {Record<string, unknown>} object */
function sortedEntries(object) {
    return Object.entries(object).sort(([a], [b]) => a.localeCompare(b));
}

/** Whether a schema declares `type` (alone or in a type list). */
function hasType(schema, type) {
    return Array.isArray(schema.type)
        ? schema.type.includes(type)
        : schema.type === type;
}

/** A type list may also spell null. The nullable flag carries that separately. */
function declaredKind(schema) {
    if (!Array.isArray(schema.type)) return schema.type;
    const nonNull = schema.type.filter((type) => type !== 'null');
    if (nonNull.length === 0) return 'null';
    return nonNull.length === 1 ? nonNull[0] : nonNull;
}

/** Keep the union's kinds only when each branch declares them. */
function unionKind(branches) {
    if (branches.some((branch) => branch.kind === undefined)) return undefined;
    const kinds = [...new Set(branches.flatMap((branch) => branch.kind))];
    if (kinds.length === 0) return 'null';
    return kinds.length === 1 ? kinds[0] : kinds;
}

/** Whether a schema is the JSON null type. */
function isNullType(schema) {
    return schema?.type === 'null';
}

/** Whether a schema's own `type` list admits null. */
function isNullable(schema) {
    return hasType(schema, 'null');
}

/**
 * Build the shape tables for a contract.
 *
 * @param {any} spec - The parsed OpenAPI document.
 * @returns {{
 *     operations: Record<string, object | string>;
 *     shapes: Record<string, object>;
 * }}
 *   The shape of each Context operation response keyed `METHOD route`, and the
 *   named shapes they refer to.
 */
export function buildResponseShapes(spec) {
    const compiler = new ShapeCompiler(spec.components?.schemas ?? {});
    /** @type {Record<string, object | string>} */
    const operations = {};
    for (const [path, item] of Object.entries(spec.paths ?? {})) {
        if (!path.startsWith(CONTEXT_BASE)) continue;
        const route = path.slice(CONTEXT_BASE.length);
        for (const method of ['get', 'post']) {
            const schema =
                item[method]?.responses?.['200']?.content?.['application/json']
                    ?.schema;
            if (!schema) continue;
            const shape = compiler.compile(schema);
            if (shape !== null) {
                operations[`${method.toUpperCase()} ${route}`] = shape;
            }
        }
    }

    // Keep only the named shapes an operation can reach.
    const reachable = new Set();
    const visit = (shape) => {
        if (typeof shape === 'string') {
            if (reachable.has(shape)) return;
            reachable.add(shape);
            visit(compiler.defs.get(shape));
            return;
        }
        if (shape === null || typeof shape !== 'object') return;
        if (shape.ref) visit(shape.ref);
        for (const child of Object.values(shape.properties ?? {})) {
            visit(child);
        }
        if (shape.items) visit(shape.items);
        if (shape.values) visit(shape.values);
    };
    Object.values(operations).forEach(visit);

    const shapes = {};
    for (const name of [...reachable].sort()) {
        const shape = compiler.defs.get(name);
        if (shape) shapes[name] = shape;
    }
    return { operations: sortObject(operations), shapes };
}

/** @param {Record<string, unknown>} object */
function sortObject(object) {
    return Object.fromEntries(sortedEntries(object));
}

/**
 * Bring a repository's response-shape tables up to date with its vendored spec.
 *
 * @param options - `root` is the repository root to write into.
 * @returns How many operations and named shapes were written, and whether the
 *   file had to be rewritten.
 */
export function writeResponseShapes({ root = clientDir } = {}) {
    const spec = yaml.load(
        readFileSync(resolve(root, 'vendor/spec/openapi.yaml'), 'utf-8'),
    );
    const { operations, shapes } = buildResponseShapes(spec);

    const lines = [
        '// @generated: Do not edit. Regenerated by scripts/generate-response-shapes.mjs.',
        '// Source: vendor/spec/openapi.yaml. See response-check.ts for how the tables are read.',
        "import type { ResponseShape } from './response-check';",
        '',
        '/** Named shapes the operation shapes refer to. */',
        'export const RESPONSE_SHAPES: Readonly<Record<string, ResponseShape>> = {',
        ...Object.entries(shapes).map(
            ([name, shape]) =>
                `    ${JSON.stringify(name)}: ${compact(shape)},`,
        ),
        '};',
        '',
        '/** The shape each Context operation response must have, by `METHOD route`. */',
        'export const OPERATION_RESPONSE_SHAPES: Readonly<',
        '    Record<string, ResponseShape | string>',
        '> = {',
        ...Object.entries(operations).map(
            ([key, shape]) => `    ${JSON.stringify(key)}: ${compact(shape)},`,
        ),
        '};',
        '',
    ];
    const output = lines.join('\n');

    const target = resolve(root, 'src/response-shapes.ts');
    const counts = {
        operations: Object.keys(operations).length,
        shapes: Object.keys(shapes).length,
    };
    if (existsSync(target) && readFileSync(target, 'utf-8') === output) {
        return { ...counts, written: false };
    }
    writeFileSync(target, output, 'utf-8');
    return { ...counts, written: true };
}

/**
 * One-line JSON for a shape, with keys unquoted where they are identifiers.
 *
 * @param {unknown} value - A shape or the name of one.
 * @returns {string} TypeScript source for the value.
 */
function compact(value) {
    return JSON.stringify(value).replace(/"([A-Za-z_][A-Za-z0-9_]*)":/g, '$1:');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const { operations, shapes, written } = writeResponseShapes();
    console.log(
        written
            ? `Generated response-shapes.ts (${operations} operations, ${shapes} shapes)`
            : `response-shapes.ts is current (${operations} operations, ${shapes} shapes)`,
    );
}
