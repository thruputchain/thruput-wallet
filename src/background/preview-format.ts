import { addressToStrkey, type ContractAddress } from "@thruputchain/client";
import {
  ContractTypeDefKind,
  ContractTypeKind,
  ContractUnionCaseKind,
  specIdKey,
  type ContractSpec,
  type ContractType,
  type ContractTypeDef,
} from "@thruputchain/client/contract";

/** The most characters that one value shows. */
export const VALUE_CHARS = 512;
/** The most characters that one preview shows, over all its values. */
export const PREVIEW_CHARS = 32_768;
/** Values nest at most this deep. */
const MAX_DEPTH = 16;
const ELLIPSIS = "…";

const STOP = Symbol("stop");

/**
 * A limit on the text that one preview makes, so that a large transaction
 * cannot freeze the approval window. Each value stops as soon as it reaches
 * its limit, before it builds more text.
 */
export function createBudget(total = PREVIEW_CHARS) {
  let remaining = total;
  let truncated = false;

  function render(write: (emit: (part: string) => void) => void): string {
    const limit = Math.min(VALUE_CHARS, remaining);
    if (limit <= 0) {
      truncated = true;
      return ELLIPSIS;
    }
    let text = "";
    try {
      write((part) => {
        if (text.length + part.length > limit) {
          text += part.slice(0, limit - text.length);
          throw STOP;
        }
        text += part;
      });
    } catch (error) {
      if (error !== STOP) throw error;
      text += ELLIPSIS;
      truncated = true;
    }
    remaining -= text.length;
    return text;
  }

  return {
    render,
    text: (value: string) => render((emit) => emit(value)),
    /** Whether any value was cut. */
    get truncated() {
      return truncated;
    },
  };
}

export type Budget = ReturnType<typeof createBudget>;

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

export interface FormatContext {
  budget: Budget;
  definitions: ReadonlyMap<string, ContractTypeDef>;
  /** A known name for an address, such as an account name. */
  label: (address: ContractAddress) => string | undefined;
}

/** A decoded value as text. Addresses show as Z StrKeys, with known names. */
export function formatValue(
  value: unknown,
  type: ContractType | undefined,
  { budget, definitions, label }: FormatContext,
): string {
  return budget.render((emit) => {
    const hex = (bytes: Uint8Array) => {
      emit("0x");
      for (const byte of bytes) emit(byte.toString(16).padStart(2, "0"));
    };

    const visit = (
      item: unknown,
      ty: ContractType | undefined,
      depth: number,
    ) => {
      if (depth >= MAX_DEPTH) {
        emit(ELLIPSIS);
        return;
      }
      const next = (child: unknown, childType?: ContractType) =>
        visit(child, childType, depth + 1);

      if (ty?.v === ContractTypeKind.Option) {
        if (item === null || item === undefined) emit("None");
        else next(item, ty.option_inner);
        return;
      }
      if (item instanceof Uint8Array) {
        if (ty?.v === ContractTypeKind.Address) {
          const address = item as ContractAddress;
          emit(addressToStrkey(address));
          const name = label(address);
          if (name) emit(` (${name})`);
        } else hex(item);
        return;
      }
      if (typeof item === "string") {
        emit(JSON.stringify(item.slice(0, VALUE_CHARS)));
        return;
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
            ? definitions.get(specIdKey(ty.named))
            : undefined;
        const record = item as Record<string, unknown>;
        if (definition?.v === ContractTypeDefKind.TypeDefUnion) {
          const union = record as { case?: unknown; value?: unknown };
          const entry = definition.union_def.cases.find(
            (candidate) => candidate.name === union.case,
          );
          emit(String(union.case));
          const payload = entry?.case_type;
          if (payload?.v === ContractUnionCaseKind.UnionCaseTuple) {
            emit("(");
            const values = Array.isArray(union.value)
              ? union.value
              : [union.value];
            values.forEach((child, index) => {
              if (index > 0) emit(", ");
              next(child, payload.tuple[index]);
            });
            emit(")");
          } else if (payload?.v === ContractUnionCaseKind.UnionCaseStruct) {
            emit(" ");
            fields(
              union.value as Record<string, unknown>,
              payload.struct_fields,
            );
          }
          return;
        }
        fields(
          record,
          definition?.v === ContractTypeDefKind.TypeDefStruct
            ? definition.struct_def.fields
            : Object.keys(record).map((name) => ({ name })),
        );
      }

      function fields(
        record: Record<string, unknown>,
        list: readonly { name: string; ty?: ContractType }[],
      ) {
        emit("{ ");
        list.forEach(({ name, ty: fieldType }, index) => {
          if (index > 0) emit(", ");
          emit(`${name}: `);
          next(record?.[name], fieldType);
        });
        emit(" }");
      }
    };

    visit(value, type, 0);
  });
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

/** Bytes as hex, cut to the value limit. */
export function formatBytes(bytes: Uint8Array, budget: Budget): string {
  return budget.render((emit) => {
    emit("0x");
    for (const byte of bytes) emit(byte.toString(16).padStart(2, "0"));
  });
}
