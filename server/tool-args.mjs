/**
 * Checks a tool call's arguments against the tool's input schema before it goes to Chrome, so a
 * mistake comes back as a message the agent can act on ("navigate needs url") instead of failing
 * deep in the extension, or being silently ignored (a misspelled argument).
 *
 * Values whose meaning is clear are converted rather than rejected, because models often send
 * them: "5" for an integer, "true" for a boolean, "[1,2]" or a single value for an array, and an
 * enum value in the wrong case.
 */

const TYPE_NAMES = { integer: 'an integer', number: 'a number', boolean: 'true or false', string: 'a string', array: 'a list', object: 'an object' };

function describe(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'a list';
  if (typeof value === 'string') return `"${value.length > 40 ? value.slice(0, 40) + '…' : value}"`;
  if (typeof value === 'object') return 'an object';
  return String(value);
}

function parseJson(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

/** The value converted to the schema's type where that's clear; anything that doesn't fit goes in problems. */
function coerce(schema, value, where, problems) {
  if (!schema || typeof schema !== 'object') return value;
  const type = schema.type;
  let v = value;

  if (type === 'integer' || type === 'number') {
    if (typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v))) v = Number(v);
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      problems.push(`${where} must be ${TYPE_NAMES[type]} (got ${describe(value)})`);
      return value;
    }
    if (type === 'integer' && !Number.isInteger(v)) {
      problems.push(`${where} must be a whole number (got ${v})`);
      return value;
    }
  } else if (type === 'boolean') {
    if (v === 'true' || v === 'false') v = v === 'true';
    if (typeof v !== 'boolean') {
      problems.push(`${where} must be true or false (got ${describe(value)})`);
      return value;
    }
  } else if (type === 'string') {
    if (typeof v === 'number' || typeof v === 'boolean') v = String(v);
    if (typeof v !== 'string') {
      problems.push(`${where} must be a string (got ${describe(value)})`);
      return value;
    }
  } else if (type === 'array') {
    if (typeof v === 'string' && v.trim().startsWith('[')) {
      const parsed = parseJson(v);
      if (parsed.ok) v = parsed.value;
    }
    if (!Array.isArray(v)) v = [v];
    const { minItems: min, maxItems: max } = schema;
    if (min !== undefined && min === max && v.length !== min) {
      problems.push(`${where} must have ${min} items (got ${v.length})`);
      return value;
    }
    if (min !== undefined && v.length < min) {
      problems.push(`${where} needs at least ${min} items (got ${v.length})`);
      return value;
    }
    if (max !== undefined && v.length > max) {
      problems.push(`${where} can have at most ${max} items (got ${v.length})`);
      return value;
    }
    v = v.map((item, i) => coerce(schema.items, item, `${where}[${i}]`, problems));
  } else if (type === 'object') {
    if (typeof v === 'string' && v.trim().startsWith('{')) {
      const parsed = parseJson(v);
      if (parsed.ok) v = parsed.value;
    }
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      problems.push(`${where} must be an object (got ${describe(value)})`);
      return value;
    }
    if (schema.properties) v = coerceObject(schema, v, `${where}.`, problems);
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(v)) {
    const match = typeof v === 'string' && schema.enum.find((e) => typeof e === 'string' && e.toLowerCase() === v.trim().toLowerCase());
    if (match) return match;
    problems.push(`${where} must be one of ${schema.enum.join(', ')} (got ${describe(value)})`);
    return value;
  }
  return v;
}

function coerceObject(schema, obj, prefix, problems) {
  const props = schema.properties || {};
  const out = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    if (!(key in props)) {
      if (schema.additionalProperties !== true) {
        problems.push(`${prefix}${key} isn't an argument here (use ${Object.keys(props).join(', ')})`);
      }
      continue;
    }
    // null means "not given" to most clients; drop it rather than fail on its type.
    if (value === null) continue;
    out[key] = coerce(props[key], value, `${prefix}${key}`, problems);
  }
  for (const key of schema.required || []) {
    // An empty string can be meant (type_text with clear, an empty <option>), so only absence counts.
    if (out[key] === undefined) {
      const hint = props[key]?.description ? `: ${props[key].description}` : '';
      problems.push(`${prefix}${key} is required${hint}`);
    }
  }
  return out;
}

/**
 * @returns {{ args: object, error: string }} the arguments to send (converted where clear), and
 *   an error message to return to the agent instead of running the tool, or '' if they're fine.
 */
export function checkToolArgs(tool, rawArgs) {
  const schema = tool.inputSchema || { type: 'object', properties: {} };
  const problems = [];
  let args = rawArgs ?? {};
  if (typeof args === 'string' && args.trim().startsWith('{')) {
    const parsed = parseJson(args);
    if (parsed.ok) args = parsed.value;
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { args: {}, error: `${tool.name} wasn't run: its arguments must be an object (got ${describe(args)}).` };
  }
  const out = coerceObject(schema, args, '', problems);
  if (problems.length === 0) return { args: out, error: '' };
  return { args: out, error: `${tool.name} wasn't run: ${problems.join('; ')}.` };
}
