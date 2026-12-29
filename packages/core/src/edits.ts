// Input normalization for the apply-edits tool. Models mix up field names
// (`oldText` vs `search`, `newText` vs `replace`/`content`) and sometimes send
// operation-style items; resolve the unambiguous synonyms and report per-item
// errors instead of discarding an entire batch over one bad entry.

export type EditOperation = "replace" | "create" | "delete";

export interface NormalizedEdit {
  path: string;
  operation: EditOperation;
  search?: string;
  replace?: string;
  content?: string;
}

export interface NormalizedEditResult {
  items: NormalizedEdit[];
  errors: string[];
}

export const MAX_APPLY_EDIT_ITEMS = 20;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function pickText(record: Record<string, unknown>, ...keys: readonly string[]): string | undefined {
  for (const key of keys) {
    if (typeof record[key] === "string") return record[key] as string;
  }
  return undefined;
}

function normalizeOperation(value: unknown): EditOperation | undefined {
  if (typeof value !== "string") return undefined;
  const op = value.trim().toLowerCase();
  if (op === "replace" || op === "edit" || op === "update" || op === "modify") return "replace";
  if (op === "create" || op === "write" || op === "add" || op === "new") return "create";
  if (op === "delete" || op === "remove" || op === "rm") return "delete";
  return undefined;
}

/**
 * Normalize one raw change item. `mode` is the list it came from:
 * - `edits`/`operations`: operation field, or inferred from fields
 * - `writes`: always a full-file create/write
 * - `deletes`: string path or object with path
 */
export function normalizeEditItem(
  raw: unknown,
  defaultPath: string | undefined,
  mode: "edit" | "write" | "delete" = "edit",
  index = 0,
): { item?: NormalizedEdit; error?: string } {
  const label = `item ${index + 1}`;
  if (mode === "delete") {
    const record = typeof raw === "string" ? { path: raw } : asRecord(raw);
    const path = (typeof raw === "string" ? raw : pickText(record, "path", "file")) ?? defaultPath;
    if (!path || !path.trim()) return { error: `${label}: delete needs a path string.` };
    return { item: { path: path.trim(), operation: "delete" } };
  }
  const record = asRecord(raw);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { error: `${label}: expected an object.` };
  }
  const path = pickText(record, "path", "file", "filePath") ?? defaultPath;
  if (!path || !path.trim()) {
    return { error: `${label}: missing path (or top-level path).` };
  }
  const normalizedPath = path.trim();
  if (mode === "write") {
    const content = pickText(record, "content", "newText", "new_string", "text", "body");
    if (content === undefined) {
      return { error: `${label} (${normalizedPath}): write needs string content.` };
    }
    return { item: { path: normalizedPath, operation: "create", content } };
  }

  const search = pickText(record, "search", "oldText", "old_string", "old_str", "oldStr", "old", "find", "target");
  const replace = pickText(record, "replace", "newText", "new_string", "newStr", "new", "replacement");
  const content = pickText(record, "content", "text", "body");
  const explicitOp = normalizeOperation(record.operation);
  let operation: EditOperation | undefined = explicitOp;
  if (!operation) {
    if (search !== undefined) operation = "replace";
    else if (content !== undefined || replace !== undefined) operation = "create";
    else operation = "replace";
  }
  if (operation === "delete") {
    return { item: { path: normalizedPath, operation: "delete" } };
  }
  if (operation === "create") {
    const value = content ?? replace;
    if (value === undefined) {
      return { error: `${label} (${normalizedPath}): create needs string content.` };
    }
    return { item: { path: normalizedPath, operation: "create", content: value } };
  }
  if (search === undefined || replace === undefined) {
    return {
      error: `${label} (${normalizedPath}): replace needs string search/oldText and replace/newText.`,
    };
  }
  if (!search) {
    return { error: `${label} (${normalizedPath}): search/oldText is empty.` };
  }
  return { item: { path: normalizedPath, operation: "replace", search, replace } };
}

/**
 * Normalize the whole tool input: `edits`/`operations` (operation style),
 * `writes` and `deletes`, with a shared top-level default path. Per-item
 * errors are collected; valid items are still returned.
 */
export function normalizeApplyEditsInput(input: unknown): NormalizedEditResult & {
  tooMany?: number;
} {
  const record = asRecord(input);
  const defaultPath = pickText(record, "path");
  const items: NormalizedEdit[] = [];
  const errors: string[] = [];
  const lists: Array<[unknown[], "edit" | "write" | "delete"]> = [
    [Array.isArray(record.edits) ? record.edits : [], "edit"],
    [Array.isArray(record.operations) ? record.operations : [], "edit"],
    [Array.isArray(record.writes) ? record.writes : [], "write"],
    [Array.isArray(record.deletes) ? record.deletes : [], "delete"],
  ];
  let index = 0;
  for (const [list, mode] of lists) {
    for (const raw of list) {
      const result = normalizeEditItem(raw, defaultPath, mode, index);
      index += 1;
      if (result.item) items.push(result.item);
      else if (result.error) errors.push(result.error);
    }
  }
  if (items.length > MAX_APPLY_EDIT_ITEMS) {
    return {
      items: [],
      errors: [
        `Too many changes in one call (${items.length}); maximum is ${MAX_APPLY_EDIT_ITEMS}. Split the batch into smaller calls.`,
      ],
      tooMany: items.length,
    };
  }
  return { items, errors };
}
