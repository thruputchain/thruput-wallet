import type { ContractAddress } from "@thruputchain/client";
import { MAX_UNSIGNED_TRANSACTION_BYTES } from "@thruputchain/client/provider";
import {
  ContractTypeDefKind,
  ContractTypeKind,
  ContractUnionCaseKind,
  specIdKey,
  type ContractSpec,
  type ContractType,
  type ContractTypeDef,
} from "@thruputchain/client/contract";

/**
 * The most characters that one preview shows, over all its values: twice the
 * largest transaction, the length of its full hex. Values that decode to far
 * more text than their bytes, such as long vectors of booleans, can pass it.
 * The wallet refuses to sign a preview that it had to cut.
 */
export const PREVIEW_CHARS = 2 * MAX_UNSIGNED_TRANSACTION_BYTES;
/** The most characters that one name shows, such as a method or argument. */
export const NAME_CHARS = 64;
/** Values nest at most this deep. */
const MAX_DEPTH = 16;
const ELLIPSIS = "…";
const STOP = Symbol("stop");

/**
 * Control, format and line-separator characters, such as newlines, bidi
 * overrides and zero-width spaces. Chain text could use them to change how
 * other text reads, so they show as U+FFFD.
 */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** Text from the chain, safe to show: hidden characters replaced. */
export function clean(text: string): string {
  return text.replace(HIDDEN, "�");
}

/**
 * Characters that draw as nothing, such as fillers, joiners and the blank
 * Braille pattern.
 */
const BLANK = /[\p{Default_Ignorable_Code_Point}\p{White_Space}\u2800\uFFFD]/gu;

/** Whether text has a character that shows, after cleaning. */
export const visible = (text: string) => clean(text).replace(BLANK, "") !== "";

/** The longest token symbol that the wallet shows, in characters. */
export const MAX_SYMBOL = 16;

/** Text from a contract: cleaned, trimmed and cut to whole characters. */
export const shown = (text: string, max: number) =>
  Array.from(clean(text).trim()).slice(0, max).join("");

/**
 * Limits on the text of one preview, so that a crafted transaction cannot
 * freeze the approval window. All values share one budget of
 * {@link PREVIEW_CHARS}. A value stops as soon as it reaches the budget,
 * before it builds more text. Names have their own, smaller limit.
 */
export function createLimits(budget = PREVIEW_CHARS) {
  let used = 0;
  let truncated = false;
  /** How many times the preview has left something out. */
  let cuts = 0;

  function render(
    write: (emit: (part: string) => void) => void,
    limit = Infinity,
  ): string {
    const room = Math.max(0, Math.min(limit, budget - used));
    let text = "";
    try {
      write((part) => {
        if (text.length + part.length > room) {
          text += part.slice(0, room - text.length);
          throw STOP;
        }
        text += part;
      });
    } catch (error) {
      if (error !== STOP) throw error;
      text += ELLIPSIS;
      truncated = true;
      cuts++;
    }
    // The ellipsis is not part of the budget, so `used` never passes it.
    used = Math.min(budget, used + text.length);
    return text;
  }

  return {
    render,
    /** A name from the chain, cleaned and cut to {@link NAME_CHARS}. */
    name: (value: string) =>
      render((emit) => emit(clean(value.slice(0, NAME_CHARS + 1))), NAME_CHARS),
    /** Record that the preview leaves something out. */
    cut() {
      truncated = true;
      cuts++;
    },
    /** Whether the preview leaves something out. */
    get truncated() {
      return truncated;
    },
    /** How many cuts so far. Compare two readings to see if a value was cut. */
    get cuts() {
      return cuts;
    },
  };
}

export type Limits = ReturnType<typeof createLimits>;

/** Named type definitions of a spec, by their spec ID. */
export function definitionsOf(spec: ContractSpec) {
  return new Map(
    spec.type_defs.map((definition) => [
      specIdKey(definitionName(definition)),
      definition,
    ]),
  );
}

function definitionName(definition: ContractTypeDef) {
  switch (definition.v) {
    case ContractTypeDefKind.TypeDefStruct:
      return definition.struct_def.name;
    case ContractTypeDefKind.TypeDefEnum:
      return definition.enum_def.name;
    case ContractTypeDefKind.TypeDefUnion:
      return definition.union_def.name;
  }
}

/** A field or case name as text: plain if it is an identifier, else quoted. */
function fieldName(name: string): string {
  const short = clean(name.slice(0, NAME_CHARS));
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(short) ? short : JSON.stringify(short);
}

export interface FormatContext {
  limits: Limits;
  definitions: ReadonlyMap<string, ContractTypeDef>;
  /** A known name for an address, such as an account name. */
  label: (address: ContractAddress) => string | undefined;
  /**
   * An address as the user sees it. The text is written when the preview is
   * built, so an open approval keeps its form if Stellar mode changes.
   */
  address: (address: ContractAddress) => string;
}

/**
 * Where a value is: inside a generic definition, its type arguments, and the
 * scope that those arguments were written in. Parameters bind lazily, when a
 * `TypeParam` asks for one, so a definition with many parameters costs nothing
 * for each value of it.
 */
type Scope = {
  params: ReadonlyMap<string, number>;
  args: readonly ContractType[];
  outer: Scope;
} | null;

/** Each generic definition's parameters, by name. Built once per definition. */
const paramIndexes = new WeakMap<
  ContractTypeDef,
  ReadonlyMap<string, number>
>();

function paramIndex(definition: ContractTypeDef): ReadonlyMap<string, number> {
  let index = paramIndexes.get(definition);
  if (!index) {
    const params =
      definition.v === ContractTypeDefKind.TypeDefStruct
        ? definition.struct_def.type_params
        : definition.v === ContractTypeDefKind.TypeDefUnion
          ? definition.union_def.type_params
          : [];
    index = new Map(params.map((param, position) => [param, position]));
    paramIndexes.set(definition, index);
  }
  return index;
}

/** The scope inside a definition, with the type arguments of `args`. */
function scopeOf(
  definition: ContractTypeDef | undefined,
  args: readonly ContractType[],
  outer: Scope,
): Scope {
  const params = definition ? paramIndex(definition) : undefined;
  return params && params.size > 0 ? { params, args, outer } : null;
}

/**
 * A type with its type parameters replaced by their arguments, and the scope
 * to read the result in. Undefined for a parameter with no argument, which a
 * spec that the decoder accepted never has. Each step goes out one scope, so
 * the walk is as long as the nesting, which `MAX_DEPTH` limits.
 */
function resolve(
  type: ContractType | undefined,
  scope: Scope,
): [ContractType | undefined, Scope] {
  while (type?.v === ContractTypeKind.TypeParam) {
    const position = scope?.params.get(type.type_param);
    if (scope === null || position === undefined) return [undefined, null];
    type = scope.args[position];
    scope = scope.outer;
  }
  return [type, scope];
}

/** The names of the kinds that have no parts. */
const KIND_NAMES: Partial<Record<ContractTypeKind, string>> = {
  [ContractTypeKind.Void]: "()",
  [ContractTypeKind.Bool]: "bool",
  [ContractTypeKind.U8]: "u8",
  [ContractTypeKind.U32]: "u32",
  [ContractTypeKind.I32]: "i32",
  [ContractTypeKind.U64]: "u64",
  [ContractTypeKind.I64]: "i64",
  [ContractTypeKind.U128]: "u128",
  [ContractTypeKind.I128]: "i128",
  [ContractTypeKind.U256]: "u256",
  [ContractTypeKind.I256]: "i256",
  [ContractTypeKind.String]: "string",
  [ContractTypeKind.Bytes]: "bytes",
  [ContractTypeKind.Address]: "address",
};

/** A decoded value as text. Addresses show with their known names. */
export function formatValue(
  value: unknown,
  type: ContractType | undefined,
  { limits, definitions, label, address: show }: FormatContext,
): string {
  return limits.render((emit) => {
    const visit = (
      item: unknown,
      declared: ContractType | undefined,
      outer: Scope,
      depth: number,
    ) => {
      if (depth >= MAX_DEPTH) {
        emit(ELLIPSIS);
        limits.cut();
        return;
      }
      const [ty, scope] = resolve(declared, outer);
      const next = (child: unknown, childType?: ContractType) =>
        visit(child, childType, scope, depth + 1);

      if (ty?.v === ContractTypeKind.Option) {
        if (item === null || item === undefined) emit("None");
        else next(item, ty.option_inner);
        return;
      }
      // An encoded value shows as the type it encodes. Bytes of a type that
      // is not known show as hex, below. It keeps its depth: the spec's own
      // nesting, and the decoder, limit how deep encodings go.
      if (ty?.v === ContractTypeKind.Encoded) {
        visit(item, ty.encoded_inner, scope, depth);
        return;
      }
      // A token travels outside the calldata, so the call shows its type.
      // The grants list shows what each call gets.
      if (ty?.v === ContractTypeKind.SignedToken) {
        emit("auth token (");
        writeTypeName(ty.signed_token_payload, scope, depth + 1, emit, limits);
        emit(")");
        return;
      }
      if (item instanceof Uint8Array) {
        if (ty?.v === ContractTypeKind.Address) {
          const address = item as ContractAddress;
          emit(show(address));
          const name = label(address);
          if (name) emit(` (${name})`);
        } else emitHex(item, emit);
        return;
      }
      if (typeof item === "string") {
        emit(JSON.stringify(clean(item.slice(0, PREVIEW_CHARS))));
        return;
      }
      if (typeof item === "bigint" && ty?.v === ContractTypeKind.Named) {
        const definition = definitions.get(specIdKey(ty.named.name));
        // An enum value shows as its case name, as the contract means it.
        if (definition?.v === ContractTypeDefKind.TypeDefEnum) {
          const name = enumCases(definition).get(item);
          // The decoder accepts only declared values. A spec that repeats a
          // case name or value could hide what the value means.
          if (name === undefined || repeatsNames(definition)) limits.cut();
          if (name !== undefined && name.length > NAME_CHARS) limits.cut();
          emit(name === undefined ? String(item) : fieldName(name));
          return;
        }
      }
      if (
        typeof item === "bigint" ||
        typeof item === "number" ||
        typeof item === "boolean"
      ) {
        emit(String(item));
        return;
      }
      if (item === null || item === undefined) {
        emit("None");
        return;
      }
      if (Array.isArray(item)) {
        emit("[");
        item.forEach((child, index) => {
          if (index > 0) emit(", ");
          next(child, elementType(ty, index));
        });
        emit("]");
        return;
      }
      if (typeof item === "object") {
        const definition =
          ty?.v === ContractTypeKind.Named
            ? definitions.get(specIdKey(ty.named.name))
            : undefined;
        // Fields and cases read the definition's parameters in this scope.
        const inner =
          ty?.v === ContractTypeKind.Named
            ? scopeOf(definition, ty.named.args, scope)
            : scope;
        const field = (child: unknown, childType?: ContractType) =>
          visit(child, childType, inner, depth + 1);
        const record = item as Record<string, unknown>;
        // The decoder keeps one value for each name, so a definition that
        // repeats a field or case name can hide a value. Refuse it as cut.
        if (definition && repeatsNames(definition)) limits.cut();
        if (definition?.v === ContractTypeDefKind.TypeDefUnion) {
          const union = record as { case?: unknown; value?: unknown };
          const entry = definition.union_def.cases.find(
            (candidate) => candidate.name === union.case,
          );
          // A case that the definition lacks, or a value for a case that
          // holds none, would not show: the preview is not complete.
          if (
            !entry ||
            (entry.case_type.v === ContractUnionCaseKind.UnionCaseVoid &&
              union.value !== undefined)
          )
            limits.cut();
          const caseName = String(union.case);
          if (caseName.length > NAME_CHARS) limits.cut();
          emit(fieldName(caseName));
          const payload = entry?.case_type;
          if (payload?.v === ContractUnionCaseKind.UnionCaseTuple) {
            emit("(");
            const values = Array.isArray(union.value)
              ? union.value
              : [union.value];
            values.forEach((child, index) => {
              if (index > 0) emit(", ");
              field(child, payload.tuple[index]);
            });
            emit(")");
          } else if (payload?.v === ContractUnionCaseKind.UnionCaseStruct) {
            emit(" ");
            fields(
              union.value as Record<string, unknown>,
              payload.struct_fields,
              field,
            );
          }
          return;
        }
        fields(
          record,
          definition?.v === ContractTypeDefKind.TypeDefStruct
            ? definition.struct_def.fields
            : Object.keys(record).map((name) => ({ name })),
          field,
        );
      }

      function fields(
        record: Record<string, unknown>,
        list: readonly { name: string; ty?: ContractType }[],
        field: (child: unknown, childType?: ContractType) => void,
      ) {
        emit("{ ");
        list.forEach(({ name, ty: fieldType }, index) => {
          if (index > 0) emit(", ");
          // A cut name could look like another field: record the cut.
          if (name.length > NAME_CHARS) limits.cut();
          emit(`${fieldName(name)}: `);
          field(record?.[name], fieldType);
        });
        emit(" }");
      }
    };

    visit(value, type, null, 0);
  });
}

/**
 * A type's name, such as `PermitGrant`, `Vec<Vote>` or `PermitGrant or
 * DeleteAllowanceGrant`. It writes through `emit`, so the preview's budget
 * stops a long one.
 */
function writeTypeName(
  type: ContractType | undefined,
  outer: Scope,
  depth: number,
  emit: (part: string) => void,
  limits: Limits,
): void {
  if (depth >= MAX_DEPTH) {
    emit(ELLIPSIS);
    limits.cut();
    return;
  }
  const [ty, scope] = resolve(type, outer);
  const part = (child: ContractType) =>
    writeTypeName(child, scope, depth + 1, emit, limits);
  const list = (children: readonly ContractType[], separator: string) =>
    children.forEach((child, index) => {
      if (index > 0) emit(separator);
      part(child);
    });
  switch (ty?.v) {
    case ContractTypeKind.Named:
      // A cut name could look like another: record the cut.
      if (ty.named.name.declared.length > NAME_CHARS) limits.cut();
      emit(fieldName(ty.named.name.declared));
      if (ty.named.args.length > 0) {
        emit("<");
        list(ty.named.args, ", ");
        emit(">");
      }
      return;
    case ContractTypeKind.AnyOf:
      list(ty.any_of, " or ");
      return;
    case ContractTypeKind.Option:
      emit("Option<");
      part(ty.option_inner);
      emit(">");
      return;
    case ContractTypeKind.Vector:
      emit("Vec<");
      part(ty.vector.element);
      emit(">");
      return;
    case ContractTypeKind.Array:
      emit("[");
      part(ty.array.element);
      emit(`; ${ty.array.len}]`);
      return;
    case ContractTypeKind.Tuple:
      emit("(");
      list(ty.tuple, ", ");
      emit(")");
      return;
    case ContractTypeKind.Encoded:
      emit("Encoded<");
      part(ty.encoded_inner);
      emit(">");
      return;
    case ContractTypeKind.SignedToken:
      emit("auth token<");
      part(ty.signed_token_payload);
      emit(">");
      return;
    default:
      emit((ty && KIND_NAMES[ty.v]) ?? "unknown type");
  }
}

/** A type's name as text, within the preview's budget. */
export function formatTypeName(type: ContractType, limits: Limits): string {
  return limits.render((emit) => writeTypeName(type, null, 0, emit, limits));
}

/** Each enum's case names, by value. Built once for each definition. */
const enumCaseNames = new WeakMap<
  ContractTypeDef,
  ReadonlyMap<bigint, string>
>();

function enumCases(
  definition: ContractTypeDef & { v: ContractTypeDefKind.TypeDefEnum },
): ReadonlyMap<bigint, string> {
  let cases = enumCaseNames.get(definition);
  if (!cases) {
    cases = new Map(
      definition.enum_def.variants.map((variant) => [
        variant.value,
        variant.name,
      ]),
    );
    enumCaseNames.set(definition, cases);
  }
  return cases;
}

const hasRepeats = (values: readonly unknown[]) =>
  new Set(values).size !== values.length;

/**
 * Whether a definition repeats a field or case name, a field name inside one
 * case, or an enum value. Checked once for each definition.
 */
const repeated = new WeakMap<ContractTypeDef, boolean>();

function repeatsNames(definition: ContractTypeDef): boolean {
  let result = repeated.get(definition);
  if (result === undefined) {
    switch (definition.v) {
      case ContractTypeDefKind.TypeDefStruct:
        result = hasRepeats(
          definition.struct_def.fields.map((field) => field.name),
        );
        break;
      case ContractTypeDefKind.TypeDefUnion:
        result =
          hasRepeats(definition.union_def.cases.map((entry) => entry.name)) ||
          definition.union_def.cases.some(
            (entry) =>
              entry.case_type.v === ContractUnionCaseKind.UnionCaseStruct &&
              hasRepeats(
                entry.case_type.struct_fields.map((field) => field.name),
              ),
          );
        break;
      case ContractTypeDefKind.TypeDefEnum:
        result =
          hasRepeats(
            definition.enum_def.variants.map((variant) => variant.name),
          ) ||
          hasRepeats(
            definition.enum_def.variants.map((variant) => variant.value),
          );
        break;
      default:
        result = false;
    }
    repeated.set(definition, result);
  }
  return result;
}

function elementType(
  type: ContractType | undefined,
  index: number,
): ContractType | undefined {
  switch (type?.v) {
    case ContractTypeKind.Array:
      return type.array.element;
    case ContractTypeKind.Vector:
      return type.vector.element;
    case ContractTypeKind.Tuple:
      return type.tuple[index];
    default:
      return undefined;
  }
}

function emitHex(bytes: Uint8Array, emit: (part: string) => void) {
  emit("0x");
  for (const byte of bytes) emit(byte.toString(16).padStart(2, "0"));
}

/** Bytes as hex. */
export function formatBytes(bytes: Uint8Array, limits: Limits): string {
  return limits.render((emit) => emitHex(bytes, emit));
}
