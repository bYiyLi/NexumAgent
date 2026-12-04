import { BrowserActionError, requireValue, nativeId, publicUrl } from "./errors.js";
import { framePage } from "./frames.js";
import { pageCommand } from "./page.js";
import { annotateScreenshot } from "./annotation.js";

const own = (o, k) => Object.hasOwn(o, k);
const normalize = (s) => typeof s === "string" ? s.replace(/\s+/g, " ").trim() : "";
const primitive = (v) => typeof v === "string" || typeof v === "boolean" || typeof v === "number";
const secret = /(?:pass(?:word|code|wd)?|secret|token|credential|authorization|api[-_]?key|session[-_]?id|csrf|xsrf|otp|one[-_]?time|cvv|cvc|card[-_]?(?:number|security)|cc[-_]?(?:number|csc))/i;
const safeIdentifier = /^[\p{L}\p{N}_:.-]+$/u;
const directAttributes = new Set(["id", "name", "type", "placeholder", "title", "aria-label", "aria-labelledby", "aria-describedby", "aria-controls", "for", "data-testid", "data-test-id", "data-qa", "data-cy", "data-key", "alt", "autocomplete", "scope", "rowspan", "colspan"]);
const structural = new Set(["main", "header", "footer", "nav", "aside", "section", "article", "form", "fieldset", "legend", "label", "table", "caption", "thead", "tbody", "tfoot", "tr", "th", "td", "ul", "ol", "li", "dl", "dt", "dd", "details", "summary", "dialog", "select", "optgroup", "option", "input", "textarea", "button", "a", "img", "video", "audio", "canvas", "iframe", "frame", "progress", "meter", "pre", "code", "p", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6"]);
const never = new Set(["head", "script", "style", "noscript", "template", "meta", "link", "base", "title"]);
const stateKeys = ["checked", "selected", "expanded", "disabled", "readonly", "required", "focused", "pressed", "invalid", "busy", "current", "multiselectable", "level", "valuemin", "valuemax", "valuetext"];
const genericRoles = new Set(["generic", "none", "presentation", "StaticText", "InlineTextBox", "RootWebArea"]);
const actionableTags = new Set(["button", "input", "select", "textarea", "summary"]);
const actionableRoles = new Set(["button", "link", "checkbox", "radio", "switch", "combobox", "listbox", "textbox", "searchbox", "slider", "spinbutton", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "treeitem"]);
const refBatchSize = 32;
// Only discard recognizably utility-style classes. Unknown classes may be real selectors.
const utility = /^(?:(?:[\w-]+:)*)(?:flex|grid|block|inline(?:-block|-flex|-grid)?|hidden|relative|absolute|fixed|sticky|(?:items|justify|self|content|gap|space-[xy]|p[trblxy]?|m[trblxy]?|w|h|min-w|min-h|max-w|max-h|text|bg|border|rounded|shadow|opacity|font|leading|tracking|overflow|z|inset|top|right|bottom|left)-(?:\d.*|\[.*\]|(?:auto|full|screen|center|start|end|between|stretch|none|sm|md|lg|xl|xs|white|black|transparent|bold|medium|normal|[a-z]+-\d+)))$/;
const sparse = (field) => new Map((field?.index ?? []).map((index, i) => [index, field.value ? field.value[i] : true]));
const urlValue = (v) => {
  if (typeof v !== "string" || !v || /^(?:javascript|data|blob|file):/i.test(v)) return undefined;
  if (/^[a-z][a-z0-9+.-]*:/i.test(v) || v.startsWith("//")) {
    const url = new URL(v, "https://example.invalid");
    if (!/^https?:$/.test(url.protocol)) return undefined;
    return v.startsWith("//") ? `//${url.host}${url.pathname}` : publicUrl(v);
  }
  return v.split(/[?#]/, 1)[0] || undefined;
};
const safeUrl = (value) => {
  try { return urlValue(value); } catch { return undefined; }
};
const documentUrl = (value) => {
  try {
    const url = new URL(value);
    if (['http:', 'https:', 'file:', 'about:'].includes(url.protocol)) return publicUrl(value);
    return `${url.protocol}[redacted]`;
  } catch { return ""; }
};
const cssString = (s) => `"${s.replace(/["\\\n\r\f\0]/g, (c) => `\\${c.codePointAt(0).toString(16)} `)}"`;

/** Decode only the fields needed by the observation. Backend DOM ids are used
 * for the native AX join inside this capture; never expose or reuse them. */
export function decodeSemanticDocument(capture, documentIndex, axNodes, options = {}) {
  const strings = capture?.strings, doc = capture?.documents?.[documentIndex];
  requireValue(Array.isArray(strings) && doc && Array.isArray(doc.nodes?.nodeType) && Array.isArray(doc.layout?.nodeIndex), "PROTOCOL_MISMATCH", "The browser did not return a native DOM snapshot.");
  const str = (index) => typeof strings[index] === "string" ? strings[index] : "";
  const n = doc.nodes, len = n.nodeType.length;
  const children = Array.from({length:len}, () => []);
  const attrs = Array.from({length:len}, (_, i) => {
    const result = Object.create(null), values = n.attributes?.[i] ?? [];
    for (let j = 0; j + 1 < values.length; j += 2) result[str(values[j])] = str(values[j+1]);
    return result;
  });
  const tags = Array.from({length:len}, (_, i) => str(n.nodeName[i]).toLowerCase());
  const roots = [];
  for (let i = 0; i < len; i++) {
    const parent = n.parentIndex[i];
    requireValue(Number.isInteger(parent) && parent >= -1 && parent < i, "PROTOCOL_MISMATCH", "The native DOM snapshot has invalid parent identity.");
    if (parent < 0) roots.push(i); else children[parent].push(i);
  }
  if (options.scopeBackendNodeId !== undefined) {
    const index = n.backendNodeId.indexOf(options.scopeBackendNodeId);
    requireValue(index >= 0, "STALE_REF", "The observed scope is no longer in the current document.");
    roots.splice(0, roots.length, index);
  }
  const layout = new Map(doc.layout.nodeIndex.map((index, i) => [index, i]));
  const displayed = (i) => {
    const index = layout.get(i);
    if (index === undefined) return false;
    const style = doc.layout.styles?.[index] ?? [];
    return !["hidden", "collapse"].includes(str(style[0])) && str(style[1]) !== "none";
  };
  const inputValue = sparse(n.inputValue), textValue = sparse(n.textValue), inputChecked = sparse(n.inputChecked), optionSelected = sparse(n.optionSelected), shadow = sparse(n.shadowRootType), documents = sparse(n.contentDocumentIndex), clickable = sparse(n.isClickable);
  const ax = new Map();
  for (const node of axNodes ?? []) {
    if (node.ignored || !Number.isInteger(node.backendDOMNodeId)) continue;
    const previous = ax.get(node.backendDOMNodeId);
    // One native identity may appear more than once. Do not substitute a
    // descendant's accessible name for its owner on an ambiguous join.
    ax.set(node.backendDOMNodeId, previous === undefined && !ax.has(node.backendDOMNodeId) ? node : null);
  }
  const info = (i) => ax.get(n.backendNodeId[i]);
  const blocked = new Uint8Array(len), included = new Uint8Array(len), inShadow = Array(len).fill(""), shadowKinds = new Map(), redacted = new Uint8Array(len), interactionHidden = new Uint8Array(len);
  const closedNameRisk = new Set();
  // Closed details content may still have a layout entry (content-visibility).
  // Only its first summary is rendered, unless the details element is open.
  const closedDetails = new Map();
  for (let i = 0; i < len; i++) if (tags[i] === "details" && !own(attrs[i],"open")) closedDetails.set(i,children[i].find(j=>tags[j] === "summary"));
  for (let i = 0; i < len; i++) {
    const p = n.parentIndex[i], a = attrs[i], tag = tags[i];
    const shadowKind = shadow.has(i) ? str(shadow.get(i)) : "";
    // Native DOMSnapshot may place shadowRootType on the first descendant
    // rather than return a document-fragment row. Keep the boundary explicit.
    const parentShadow = p >= 0 ? inShadow[p] : "";
    if (shadowKind && (shadowKind !== parentShadow || n.nodeType[i] === 11)) {
      shadowKinds.set(i, shadowKind);
      if (shadowKind === "closed") {
        // Native AX names/values on enclosing elements may include text from
        // a closed descendant. Do not export those derived strings either.
        for (let ancestor=p;ancestor>=0&&!closedNameRisk.has(ancestor);ancestor=n.parentIndex[ancestor]) closedNameRisk.add(ancestor);
      }
    }
    // Never let an open root nested inside a closed/UA root make its
    // descendants observable. Native captures can flatten shadow fragments.
    inShadow[i] = ["closed","user-agent"].includes(parentShadow) ? parentShadow : shadowKind || parentShadow;
    const sensitive = ["input", "textarea", "select"].includes(tag) || own(a,"contenteditable") ?
      a.type === "password" || secret.test([a.id, a.name, a.autocomplete, a["aria-label"], a.placeholder].filter(Boolean).join(" ")) : false;
    redacted[i] = sensitive || (p >= 0 && redacted[p]) ? 1 : 0;
    // Accessibility-hidden and inert branches remain useful semantic data,
    // but their descendants cannot be offered as interaction candidates.
    interactionHidden[i] = options.interactionHidden || a["aria-hidden"] === "true" || own(a,"inert") || (p >= 0 && interactionHidden[p]) ? 1 : 0;
    // A hidden input is not a user-visible control; UA/closed shadow content
    // must not be exported even when CDP is able to read it.
    blocked[i] = (p >= 0 && blocked[p]) || (closedDetails.has(p) && closedDetails.get(p) !== i) || never.has(tag) || tag === "input" && a.type === "hidden" || own(a,"hidden") || own(a,"data-nexum-visual-layer") || own(a,"data-nexum-visual-icon") || ["closed","user-agent"].includes(inShadow[i]) ? 1 : 0;
  }
  // Native layout excludes collapsed options and display:contents wrappers.
  // Retain a select's actual options and relevant ancestor containers, not
  // arbitrary hidden branches. Text nodes belong to the nearest kept owner.
  for (let i = len - 1; i >= 0; i--) {
    if (blocked[i]) {
      if (shadowKinds.get(i) === "closed" && !blocked[n.parentIndex[i]]) included[i] = 1;
      continue;
    }
    const tag = tags[i], a = attrs[i], p = n.parentIndex[i];
    if (n.nodeType[i] === 3 && redacted[i]) continue;
    const frame = tag === "iframe" || tag === "frame";
    const option = tag === "option" || tag === "optgroup";
    let keep = displayed(i) || option || (n.nodeType[i] === 11 && shadowKinds.has(i)) || children[i].some((j) => included[j]);
    if (option) {
      let parent = p;
      while (parent >= 0 && tags[parent] === "optgroup") parent = n.parentIndex[parent];
      keep = parent >= 0 && tags[parent] === "select" && displayed(parent) && !blocked[parent];
    }
    if (frame && !displayed(i)) keep = false;
    if (n.nodeType[i] === 3) keep = displayed(i) && normalize(str(n.nodeValue[i])) !== "";
    included[i] = keep ? 1 : 0;
  }
  const classes = (a) => (a.class ?? "").split(/\s+/).filter((c) => c && !utility.test(c) && !secret.test(c)).join(" ");
  const documentSelectors = new Map();
  for (let i = 0; i < len; i++) {
    if (n.nodeType[i] !== 1 || ["closed","user-agent"].includes(inShadow[i])) continue;
    for (const key of ["id","name","data-testid"]) {
      const val = attrs[i][key];
      if (!val) continue;
      const token = key === "id" ? `${key}:${val}` : `${tags[i]}:${key}:${val}`;
      documentSelectors.set(token, (documentSelectors.get(token) ?? 0) + 1);
    }
  }
  const selectorFor = (i) => {
    if (["closed","user-agent"].includes(inShadow[i])) return undefined;
    const tag = tags[i], a = attrs[i];
    for (const key of ["id","name","data-testid"]) {
      if (a[key] && documentSelectors.get(key === "id" ? `${key}:${a[key]}` : `${tag}:${key}:${a[key]}`) === 1)
        return `${tag}[${key}=${cssString(a[key])}]`;
    }
    // Exact observed DOM path, not an identity. A later locator must re-check
    // both the frame and its business target after any page change.
    const parts = [];
    for (let j = i; j >= 0 && n.nodeType[j] === 1; j = n.parentIndex[j]) {
      const p = n.parentIndex[j], t = tags[j];
      if (!/^[a-z][a-z0-9-]*$/.test(t)) return undefined;
      const same = p < 0 ? [j] : children[p].filter((k) => n.nodeType[k] === 1 && tags[k] === t);
      parts.unshift(`${t}${same.length > 1 ? `:nth-of-type(${same.indexOf(j)+1})` : ""}`);
      if (shadowKinds.has(j)) break;
    }
    return parts.join(" > ") || undefined;
  };
  const rows = [], frames = [], targets = [], warnings = new Set(), emittedShadow = new Set(), identities = new Map();
  const rowIdentity = (row, nativeIdentity) => {
    identities.set(row, `${str(doc.frameId)}:${nativeIdentity}`);
    return row;
  };
  const pending = roots.slice().reverse().map(i => ({i,depth:0}));
  while (pending.length) {
    const {i,depth} = pending.pop();
    if (!included[i]) continue;
    const tag = tags[i], a = attrs[i], axNode = info(i), type = n.nodeType[i];
    let d = depth;
    const kind = shadowKinds.get(i);
    if (kind && kind !== "user-agent") {
      const key = `${n.parentIndex[i]}:${kind}`;
      if (!emittedShadow.has(key)) {
        emittedShadow.add(key);
        rows.push(rowIdentity({depth:d,tag:"#shadow-root",attributes:{mode:kind},...(kind === "closed" ? {locatorSupported:false} : {})}, `shadow:${n.backendNodeId[n.parentIndex[i]]}:${kind}`));
      }
      d++;
      if (kind === "closed") warnings.add("shadow_content_unavailable");
      if (kind !== "open") continue;
    }
    if (blocked[i]) continue;
    if (type === 3) {
      if (!redacted[i]) rows.push(rowIdentity({depth:d,tag:"#text",text:normalize(str(n.nodeValue[i]))}, n.backendNodeId[i]));
      continue;
    }
    const role = axNode?.role?.value;
    const realRole = typeof role === "string" && !genericRoles.has(role) ? role : undefined;
    const attributes = Object.create(null), redactedUrls = [];
    for (const [key,value] of Object.entries(a)) {
      if (key === "href" || key === "src") {
        const url = safeUrl(value);
        if (url) attributes[key] = url;
        if (value && url !== value) redactedUrls.push(key);
      } else if (directAttributes.has(key) && value !== "" && (key !== "autocomplete" || !redacted[i])) attributes[key] = value;
      else if (/^data-[a-z][a-z0-9-]*-id$/.test(key) && !secret.test(key) && safeIdentifier.test(value)) attributes[key] = value;
    }
    const cls = classes(a); if (cls) attributes.class = cls;
    const states = Object.create(null);
    for (const key of redactedUrls) states[`${key}Redacted`] = true;
    if (!realRole && a.role) attributes.role = a.role;
    if (a["aria-hidden"] === "true") states.ariaHidden = true;
    if (own(a,"inert")) states.inert = true;
    const props = new Map((axNode?.properties ?? []).map(x => [x.name,x.value?.value]));
    for (const key of stateKeys) if (props.has(key) && primitive(props.get(key))) states[key] = props.get(key);
    for (const [attr,key] of [["aria-current","current"],["aria-expanded","expanded"],["aria-pressed","pressed"],["aria-checked","checked"],["aria-selected","selected"],["aria-disabled","disabled"],["aria-invalid","invalid"],["aria-busy","busy"],["aria-readonly","readonly"],["aria-required","required"]]) {
      if (!own(states,key) && own(a,attr)) states[key] = a[attr] === "true" ? true : a[attr] === "false" ? false : a[attr];
    }
    for (const key of ["disabled","readonly","required","multiple","open"]) if (own(a,key) && !own(states,key)) states[key] = true;
    if (["", "true", "false", "plaintext-only"].includes(a.contenteditable)) states.contenteditable = a.contenteditable !== "false";
    if (tag === "dialog" && own(a,"open")) states.open = true;
    if (tag === "input" && ["checkbox","radio"].includes(a.type)) states.checked = inputChecked.has(i);
    if (tag === "option") states.selected = optionSelected.has(i);
    if (clickable.has(i) && !realRole && !structural.has(tag)) states.clickable = true;
    if (closedNameRisk.has(i)) delete states.valuetext;
    if (redacted[i]) { states.valueRedacted = true; delete states.valuetext; }
    else if (tag === "input" || tag === "textarea" || tag === "select" || tag === "option") {
      let value;
      if (tag === "option") value = own(a,"value") ? a.value : normalize(children[i].filter(j => n.nodeType[j] === 3).map(j => str(n.nodeValue[j])).join(""));
      else if (inputValue.has(i)) value = str(inputValue.get(i));
      else if (textValue.has(i)) value = str(textValue.get(i));
      else if (tag === "select") {
        const selected = [], scan = children[i].slice();
        while(scan.length) { const j = scan.shift(); if (tags[j] === "option" && optionSelected.has(j)) selected.push(own(attrs[j],"value") ? attrs[j].value : normalize(children[j].filter(k => n.nodeType[k] === 3).map(k => str(n.nodeValue[k])).join(""))); else if (tags[j] === "optgroup") scan.unshift(...children[j]); }
        // HTMLSelectElement.value is the first selected option even for
        // multiple selects; every actual selected option is retained below.
        value = selected[0] ?? "";
      } else if (tag === "input" && ["checkbox","radio","button","submit","reset"].includes(a.type)) value = a.value ?? (["checkbox","radio"].includes(a.type) ? "on" : "");
      // Do not infer a live text input from its initial HTML value.
      if (value !== undefined) states.value = value;
    } else if (primitive(axNode?.value?.value) && !redacted[i] && !closedNameRisk.has(i)) states.value = axNode.value.value;
    const frame = tag === "iframe" || tag === "frame";
    const directText = redacted[i] ? "" : normalize(children[i].filter(j => n.nodeType[j] === 3 && included[j]).map(j => str(n.nodeValue[j])).join(" "));
    const accessibleName = redacted[i] || closedNameRisk.has(i) ? undefined : normalize(axNode?.name?.value) || undefined;
    const semantic = type === 1 && tag !== "html" && tag !== "body" && (structural.has(tag) || realRole || Object.keys(attributes).some(k => !["title","alt","aria-label"].includes(k)) || Object.keys(states).length || directText || tag.includes("-"));
    if (semantic) {
      const row = {depth:d++,tag,...(realRole ? {role:realRole}:{}),...(accessibleName ? {name:accessibleName}:{}),...(directText && directText !== accessibleName ? {text:directText}:{}),...(Object.keys(attributes).length ? {attributes}:{}),...(Object.keys(states).length ? {states}:{})};
      const isActionable = !interactionHidden[i] && (clickable.get(i) === true || actionableTags.has(tag) ||
        tag === "a" && own(a,"href") || tag === "label" && own(a,"for") ||
        states.contenteditable === true || actionableRoles.has(realRole));
      // DOMSnapshot uses Blink layout coordinates, whose scale can differ
      // from CSS pixels. Read public bounds from the same native nodes used
      // by the Ref batch below, in their own document's CSS viewport.
      if (isActionable) {
        row.actionable = true;
        targets.push({row,backendNodeId:n.backendNodeId[i]});
      }
      if (frame) {
        const frameSelector = selectorFor(i);
        if (frameSelector) row.frameSelector = frameSelector;
        frames.push({row, documentIndex:documents.get(i), frameSelector, backendNodeId:n.backendNodeId[i], interactionHidden:interactionHidden[i] === 1});
      }
      rows.push(rowIdentity(row, n.backendNodeId[i]));
    }
    for (let j = children[i].length-1; j >= 0; j--) {
      const child = children[i][j];
      // Direct visible text is already carried by the nearest retained owner.
      if (semantic && n.nodeType[child] === 3) continue;
      pending.push({i:child,depth:d});
    }
  }
  return {rows,frames,targets,identities,warnings:[...warnings],url:documentUrl(str(doc.documentURL)),title:str(doc.title),frameId:str(doc.frameId)};
}

export function filterSemanticRows(rows, options = {}) {
  const parents = [], ancestors = [], keep = new Set();
  rows.forEach((row, index) => {
    while (ancestors.length && rows[ancestors.at(-1)].depth >= row.depth) ancestors.pop();
    parents[index] = ancestors.at(-1);
    ancestors.push(index);
    if (row.depth > (options.maxDepth ?? Infinity)) return;
    const meaningful = row.actionable || row.role || row.name || row.text || row.frameSelector ||
      row.tag.startsWith("#") || Object.keys(row.states ?? {}).length || Object.keys(row.attributes ?? {}).some(key => key !== "class");
    if (options.interactiveOnly ? row.actionable : !options.compact || meaningful) {
      for (let current = index; current !== undefined; current = parents[current]) keep.add(current);
    }
  });
  return rows.filter((_, index) => keep.has(index));
}

const metadataBytes = value => {
  const { screenshot, ...metadata } = value;
  return new TextEncoder().encode(JSON.stringify(metadata)).byteLength;
};
export function boundSemanticObservation(value, maxBytes = 1024 * 1024) {
  if (metadataBytes(value) <= maxBytes) return value;
  const nodes = value.nodes;
  value = { ...value, nodes: [], truncated: true, coverage: "partial", warnings: [...new Set([...value.warnings, "observation_byte_budget_exhausted"])] };
  // A truncated delta cannot reliably describe deletions. Return a bounded
  // full projection and reset the baseline instead of claiming an exact diff.
  delete value.diff;
  if (value.mode !== undefined) value.mode = "full";
  delete value.annotations;
  requireValue(metadataBytes(value) <= maxBytes, "OUTPUT_TOO_LARGE", "The observation budget cannot hold its page metadata.");
  let low = 0, high = nodes.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    value.nodes = nodes.slice(0, middle);
    if (metadataBytes(value) <= maxBytes) low = middle;
    else high = middle - 1;
  }
  value.nodes = nodes.slice(0, low);
  return value;
}

function semanticDiff(ctx, observation, identities, options) {
  const baselines = (ctx.lease.semanticObservations ??= new Map());
  const target = observation.target;
  const key = JSON.stringify([target.tabId, options.scope ?? null, options.interactiveOnly === true, options.compact === true, options.maxDepth ?? null]);
  const identity = JSON.stringify([target.browserId, target.bootId, target.browserSessionId, target.generation, target.pageVersion, target.controlEpoch, ctx.router.referenceLease(ctx)]);
  const previous = baselines.get(key);
  baselines.delete(key);
  const current = new Map(observation.nodes.map(row => [identities.get(row), row]));
  if (observation.truncated || current.size !== observation.nodes.length || metadataBytes(observation) > 1024 * 1024) {
    return { ...observation, mode: "full", warnings: [...observation.warnings, "diff_baseline_unavailable"] };
  }
  while (baselines.size >= 8) baselines.delete(baselines.keys().next().value);
  baselines.set(key, { identity, rows: current });
  if (!previous || previous.identity !== identity) return { ...observation, mode: "full" };
  const added = [], removed = [], changed = [];
  for (const [key, row] of current) {
    const before = previous.rows.get(key);
    if (!before) added.push(row);
    else if (JSON.stringify(before) !== JSON.stringify(row)) changed.push({ before, after: row });
  }
  for (const [key, row] of previous.rows) if (!current.has(key)) removed.push(row);
  return { ...observation, nodes: [], mode: "diff", diff: { added, removed, changed } };
}

async function semanticScope(ctx, scope, send, executionContextId) {
  const result = await send("Runtime.callFunctionOn", {
    executionContextId,
    functionDeclaration: pageCommand.toString(),
    arguments: [{ value: { command: "nativeNodes", query: { kind: "selector", selector: scope }, pageVersion: ctx.router.target(ctx.target.tabId, ctx.lease).pageVersion, leaseId: ctx.router.referenceLease(ctx) } }],
    awaitPromise: true,
    returnByValue: false,
  });
  const objectId = result.result?.objectId;
  try {
    requireValue(!result.exceptionDetails && result.result?.subtype === "node" && typeof objectId === "string", "INVALID_TARGET", "The observation scope must identify one current native element.");
    const described = await send("DOM.describeNode", { objectId });
    requireValue(Number.isInteger(described.node?.backendNodeId), "STALE_REF", "The scoped native node is unavailable.");
    return described.node.backendNodeId;
  } finally {
    if (typeof objectId === "string") await send("Runtime.releaseObject", { objectId });
  }
}

async function annotationTargets(ctx, nodes, viewport) {
  const annotations = [];
  for (const row of nodes) {
    if (!row.actionable || !row.ref || !row.bounds) continue;
    ctx.signal?.throwIfAborted();
    const geometry = await ctx.router.page(ctx, { command: "keyboardTarget", ref: row.ref, framePath: row.framePath ?? [], requireFullBounds: true });
    if (!geometry?.rect) continue;
    const bounds = { x: geometry.rect.x - (viewport.x ?? 0), y: geometry.rect.y - (viewport.y ?? 0), width: geometry.rect.width, height: geometry.rect.height };
    if (!Object.values(bounds).every(Number.isFinite) || bounds.width <= 0 || bounds.height <= 0 ||
        bounds.x < 0 || bounds.y < 0 || bounds.x + bounds.width > viewport.width || bounds.y + bounds.height > viewport.height) continue;
    if (annotations.length === 200) return { annotations, truncated: true };
    annotations.push({ label: String(annotations.length + 1), ref: row.ref, ...(row.role ? { role: row.role } : {}), ...(row.name ? { name: row.name } : {}), bounds, ...(row.framePath ? { framePath: row.framePath } : {}) });
  }
  return { annotations, truncated: false };
}

const captureOptions = {computedStyles:["visibility","display"],includePaintOrder:false,includeDOMRects:false};
const expectedFrameFailure = (cause) => cause instanceof BrowserActionError && ["INVALID_TARGET","AMBIGUOUS_TARGET","STALE_REF","PERMISSION_DENIED","UNSUPPORTED"].includes(cause.code);
const missingBackendNode = (cause) => /(?:no node with given id|could not find node with given id)/i.test(String(cause?.message ?? cause));

/** Serialized into the current isolated document world with actual DOM nodes. */
export async function captureSemanticNodeBatch(resolver, input, ...nodes) {
  const refNodes = nodes.filter((_, index) => input.captureRefs[index]);
  const references = refNodes.length ? await resolver(input, ...refNodes) : { ok: true, value: [] };
  if (!references?.ok || !Array.isArray(references.value)) return references;
  if (references.value.length !== refNodes.length)
    return { ok: false, error: { code: "PROTOCOL_MISMATCH", message: "The native reference batch has inconsistent node identities." } };
  let referenceIndex = 0;
  return { ok: true, value: nodes.map((node, index) => {
    const reference = input.captureRefs[index] ? references.value[referenceIndex++] : {};
    if (!node?.isConnected || node.ownerDocument !== document || typeof node.getBoundingClientRect !== "function") return reference;
    const rect = node.getBoundingClientRect();
    const bounds = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    return Object.values(bounds).every(Number.isFinite) && bounds.width > 0 && bounds.height > 0
      ? { ...reference, bounds } : reference;
  }) };
}

async function bindSemanticRefs(ctx, targets, send, executionContextId, pageVersion) {
  const warnings = new Set();
  if (!targets.length) return [];
  requireValue(Number.isInteger(executionContextId) && executionContextId > 0, "PROTOCOL_MISMATCH", "The browser did not provide the isolated document context for semantic references.");
  requireValue(Number.isSafeInteger(pageVersion) && pageVersion > 0, "PROTOCOL_MISMATCH", "The semantic observation has no valid page version.");
  const leaseId = ctx.router.referenceLease(ctx);
  requireValue(typeof leaseId === "string" && leaseId.length > 0, "PROTOCOL_MISMATCH", "The semantic observation has no current Run lease identity.");
  for (let offset = 0; offset < targets.length; offset += refBatchSize) {
    ctx.signal?.throwIfAborted();
    const batch = targets.slice(offset, offset + refBatchSize), resolved = [];
    const lookups = await Promise.allSettled(batch.map(async (target) => {
      if (!Number.isInteger(target.backendNodeId) || target.backendNodeId <= 0) {
        if (target.captureRef !== false) target.row.refUnavailable = "native_identity_unavailable";
        warnings.add("element_bounds_unavailable");
        return;
      }
      const result = await send("DOM.resolveNode", {backendNodeId:target.backendNodeId,executionContextId});
      const objectId = result?.object?.objectId;
      if (typeof objectId !== "string" || !objectId) {
        if (target.captureRef !== false) target.row.refUnavailable = "node_unavailable";
        warnings.add("element_bounds_unavailable");
        return;
      }
      resolved.push({target,objectId});
    }));
    const fatal = lookups.find((result) => result.status === "rejected" && !missingBackendNode(result.reason));
    for (let i = 0; i < lookups.length; i++) {
      const result = lookups[i];
      if (result.status === "rejected" && missingBackendNode(result.reason)) {
        if (batch[i].captureRef !== false) batch[i].row.refUnavailable = "node_unavailable";
        warnings.add("element_bounds_unavailable");
      }
    }
    let callError;
    if (fatal) callError = fatal.reason;
    else if (resolved.length) {
      try {
        const response = await send("Runtime.callFunctionOn", {
          executionContextId,
          functionDeclaration: `async function(input,...nodes){return (${captureSemanticNodeBatch.toString()})(${pageCommand.toString()},input,...nodes);}`,
          arguments: [
            {value:{command:"captureRefs",pageVersion,leaseId,captureRefs:resolved.map(({target}) => target.captureRef !== false)}},
            ...resolved.map(({objectId}) => ({objectId})),
          ],
          awaitPromise:true,
          returnByValue:true,
        });
        const payload = response?.result?.value;
        if (response?.exceptionDetails || !payload?.ok || !Array.isArray(payload.value) || payload.value.length !== resolved.length) {
          const error = payload?.error;
          callError = new BrowserActionError(
            error?.code ?? "PROTOCOL_MISMATCH",
            error?.message ?? "The browser returned an invalid semantic reference batch.",
            error?.reason,
          );
        } else {
          for (let i = 0; i < resolved.length; i++) {
            const result = payload.value[i], row = resolved[i].target.row;
            const bounds = result?.bounds;
            if (bounds && ["x", "y", "width", "height"].every(key => Number.isFinite(bounds[key])) && bounds.width > 0 && bounds.height > 0)
              row.bounds = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
            else warnings.add("element_bounds_unavailable");
            if (resolved[i].target.captureRef === false) continue;
            if (typeof result?.ref === "string" && result.ref.length > 0) row.ref = result.ref;
            else if (["node_unavailable","reference_budget_exhausted"].includes(result?.reason))
              row.refUnavailable = result.reason;
            else {
              callError = new BrowserActionError("PROTOCOL_MISMATCH", "The browser returned an invalid semantic reference result.");
              break;
            }
          }
        }
      } catch (cause) {
        callError = cause;
      }
    }
    const releases = await Promise.allSettled(resolved.map(({objectId}) => send("Runtime.releaseObject",{objectId})));
    if (callError) throw callError;
    const releaseFailure = releases.find((result) => result.status === "rejected");
    if (releaseFailure) throw releaseFailure.reason;
    if (batch.some(({row}) => row.refUnavailable === "native_identity_unavailable" || row.refUnavailable === "node_unavailable"))
      warnings.add("element_ref_unavailable");
    if (batch.some(({row}) => row.refUnavailable === "reference_budget_exhausted"))
      warnings.add("element_ref_budget_exhausted");
  }
  return [...warnings];
}

/** A read-only observation scoped by the same Browser lease and frame router
 * as Locator. No HTML export, page writes, scrolling or synthetic clicks. */
export async function observeSemantic(ctx, options = {}) {
  if (typeof options === "boolean") options = { screenshot: options };
  requireValue(options && typeof options === "object" && !Array.isArray(options));
  const screenshot = options.screenshot === true;
  requireValue(options.annotate !== true || screenshot, "INVALID_ARGUMENT", "Annotated observation requires screenshot:true.");
  for (const name of ["screenshot", "annotate", "diff", "interactiveOnly", "compact"])
    requireValue(options[name] === undefined || typeof options[name] === "boolean");
  requireValue(options.maxDepth === undefined || Number.isInteger(options.maxDepth) && options.maxDepth >= 0 && options.maxDepth <= 64);
  requireValue(options.maxBytes === undefined || Number.isInteger(options.maxBytes) && options.maxBytes >= 1 && options.maxBytes <= 16 * 1024 * 1024);
  requireValue(options.scope === undefined || typeof options.scope === "string" && options.scope.length > 0 && options.scope.length <= 8192);
  const router = ctx.router, target = router.target(ctx.target.tabId,ctx.lease);
  const verify = () => {
    ctx.signal?.throwIfAborted();
    const current = router.target(ctx.target.tabId,ctx.lease);
    requireValue(current.pageVersion === target.pageVersion && current.controlEpoch === target.controlEpoch, "STALE_REF", "The document or control identity changed during observation.");
  };
  const tab = await ctx.chrome.tabs.get(nativeId(ctx.target.tabId));
  const dialog = router.dialog(ctx);
  if (dialog) {
    requireValue(!screenshot, "INVALID_TARGET", "A native dialog blocks the combined observation; read the dialog and use the screenshot separately.", "dialog_already_open");
    verify();
    if (options.diff) ctx.lease.semanticObservations?.clear();
    return boundSemanticObservation({target,title:tab.title ?? "",url:documentUrl(tab.url ?? ""),readyState:"unknown",coverage:"partial",warnings:["native_dialog_open"],nodes:[],dialog:{type:dialog.type,message:dialog.message},...(options.diff ? {mode:"full"} : {})}, options.maxBytes);
  }
  const readyState = await router.page(ctx,{command:"readyState"});
  if (options.scope !== undefined) {
    const count = await router.page(ctx, { command: "count", query: { kind: "selector", selector: options.scope } });
    requireValue(count === 1, count > 1 ? "AMBIGUOUS_TARGET" : "INVALID_TARGET", "A semantic scope must identify one element in the current document.");
  }
  const capture = await router.send(ctx,"DOMSnapshot.captureSnapshot",captureOptions);
  requireValue(Array.isArray(capture?.documents) && capture.documents.length > 0,"PROTOCOL_MISMATCH","The browser did not return a document snapshot.");
  const warnings = new Set(), activeFrames = new Set();
  const read = async (data,index,send,path,executionContextId,interactionHidden = false) => {
    verify();
    const doc = data.documents[index], frameId = data.strings[doc.frameId];
    requireValue(typeof frameId === "string" && !activeFrames.has(frameId),"PROTOCOL_MISMATCH","The native document frame identity is missing or recursive.");
    activeFrames.add(frameId);
    try {
    await send("Accessibility.enable",{});
    const ax = await send("Accessibility.getFullAXTree",{frameId});
    requireValue(Array.isArray(ax?.nodes),"PROTOCOL_MISMATCH","The browser did not return native accessibility nodes.");
    const contextId = executionContextId ?? (options.scope !== undefined ? await router.frameContext(ctx,frameId,"extension") : undefined);
    const scopeBackendNodeId = options.scope !== undefined && path.length === 0
      ? await semanticScope(ctx, options.scope, send, contextId) : undefined;
    const decoded = decodeSemanticDocument(data,index,ax.nodes,{scopeBackendNodeId,interactionHidden});
    for (const w of decoded.warnings) warnings.add(w);
    if (path.length) for (const row of decoded.rows) row.framePath = [...path];
    const refRows = new Set(decoded.targets.map(target => target.row));
    const bindings = [...decoded.targets, ...decoded.frames.filter(frame => !refRows.has(frame.row)).map(frame => ({ row: frame.row, backendNodeId: frame.backendNodeId, captureRef: false }))];
    if (bindings.length) {
      const refContext = contextId ?? await router.frameContext(ctx,frameId,"extension");
      for (const warning of await bindSemanticRefs(ctx,bindings,send,refContext,target.pageVersion))
        warnings.add(warning);
    }
    const byRow = new Map(decoded.frames.map(f=>[f.row,f]));
    const rows = [];
    for (const row of decoded.rows) {
      rows.push(row);
      const frame = byRow.get(row);
      if (!frame) continue;
      const marker = {depth:row.depth+1,tag:"#document"};
      decoded.identities.set(marker, `${decoded.frameId}:document:${frame.backendNodeId}`);
      if (options.scope !== undefined) continue;
      if (!frame.frameSelector || path.length >= 8) {
        marker.states={accessible:false,reason:"frame_locator_unavailable"}; warnings.add("frame_locator_unavailable"); rows.push(marker); continue;
      }
      try {
        let nested;
        // Resolve the observed frame owner again via the existing native frame
        // adapter, even when a same-renderer document was included in capture.
        nested = await framePage(ctx,{command:"readyState"},[...path,frame.frameSelector],async ({native,frameId:currentFrame,executionContextId:frameContextId,ownerBackendNodeId})=>{
          requireValue(ownerBackendNodeId === frame.backendNodeId, "STALE_REF", "The original frame owner changed during observation.");
          let nextData = data, nextIndex = frame.documentIndex;
          if (nextIndex !== undefined)
            requireValue(data.strings[data.documents[nextIndex]?.frameId] === currentFrame, "STALE_REF", "The original frame document changed during observation.");
          if (nextIndex === undefined) {
            nextData = await native("DOMSnapshot.captureSnapshot",captureOptions);
            nextIndex = nextData.documents.findIndex(d=>nextData.strings[d.frameId] === currentFrame);
          }
          requireValue(nextIndex >= 0 && nextData.documents[nextIndex],"STALE_REF","The observed frame document is no longer available.");
          return read(nextData,nextIndex,native,[...path,frame.frameSelector],frameContextId,frame.interactionHidden);
        });
        marker.attributes={url:nested.url}; rows.push(marker);
        for (const child of nested.rows) {
          const projected = {...child,depth:child.depth+row.depth+2};
          rows.push(projected);
          decoded.identities.set(projected, nested.identities.get(child));
        }
      } catch (cause) {
        if (!expectedFrameFailure(cause)) throw cause;
        verify(); marker.states={accessible:false,reason:cause.code}; warnings.add("frame_unavailable"); rows.push(marker);
      }
    }
    return {...decoded,rows};
    } finally { activeFrames.delete(frameId); }
  };
  const observed = await read(capture,0,(method,params)=>router.send(ctx,method,params),[],undefined);
  verify();
  const after = await ctx.chrome.tabs.get(nativeId(ctx.target.tabId));
  requireValue(after.url === tab.url && observed.url === documentUrl(after.url ?? ""),"STALE_REF","The page address changed during observation.");
  const filtered = filterSemanticRows(observed.rows, options);
  let observation = boundSemanticObservation({target,title:observed.title,url:observed.url,readyState:["loading","interactive","complete"].includes(readyState)?readyState:"unknown",coverage:warnings.size?"partial":"complete",warnings:[...warnings],nodes:filtered,...(screenshot ? { screenshotMimeType: "image/jpeg" } : {})}, options.maxBytes);
  let viewport, annotations;
  if (options.annotate) {
    const layout = await router.send(ctx, "Page.getLayoutMetrics", {});
    const size = layout.cssVisualViewport ?? layout.visualViewport;
    requireValue(size && Number.isFinite(size.clientWidth ?? size.width) && Number.isFinite(size.clientHeight ?? size.height), "PROTOCOL_MISMATCH", "The annotated screenshot has no native viewport.");
    viewport = { width: size.clientWidth ?? size.width, height: size.clientHeight ?? size.height, x: size.offsetX ?? 0, y: size.offsetY ?? 0 };
    const candidates = await annotationTargets(ctx, observation.nodes, viewport);
    annotations = candidates.annotations;
    if (candidates.truncated) {
      observation.coverage = "partial";
      observation.warnings = [...observation.warnings, "annotation_node_budget_exhausted"];
    }
  }
  let image = screenshot ? await router.screenshot(ctx,{}) : undefined;
  verify();
  const finalTab = screenshot ? await ctx.chrome.tabs.get(nativeId(ctx.target.tabId)) : after;
  verify();
  requireValue(finalTab.url === after.url,"STALE_REF","The page address changed during observation.");
  if (options.annotate) {
    const layout = await router.send(ctx, "Page.getLayoutMetrics", {});
    const size = layout.cssVisualViewport ?? layout.visualViewport;
    const currentViewport = size && { width: size.clientWidth ?? size.width, height: size.clientHeight ?? size.height, x: size.offsetX ?? 0, y: size.offsetY ?? 0 };
    requireValue(JSON.stringify(viewport) === JSON.stringify(currentViewport), "STALE_REF", "The native viewport changed during annotated capture.");
    const stable = (await annotationTargets(ctx, observation.nodes, viewport)).annotations;
    annotations = annotations.filter(entry => stable.some(current => current.ref === entry.ref &&
      ["x", "y", "width", "height"].every(key => current.bounds[key] === entry.bounds[key])));
    annotations.forEach((entry, index) => { entry.label = String(index + 1); });
    observation.annotations = annotations;
    const budget = options.maxBytes ?? 1024 * 1024;
    if (metadataBytes(observation) > budget) {
      observation.coverage = "partial";
      observation.truncated = true;
      observation.warnings = [...observation.warnings, "annotation_byte_budget_exhausted"];
      while (annotations.length && metadataBytes(observation) > budget) annotations.pop();
      requireValue(metadataBytes(observation) <= budget, "OUTPUT_TOO_LARGE", "The observation budget cannot hold the annotation metadata.");
    }
    image = await annotateScreenshot(image, annotations, viewport, ctx.signal);
    verify();
  }
  if (options.diff) {
    const fullObservation = observation;
    observation = semanticDiff(ctx, observation, observed.identities, options);
    const bounded = boundSemanticObservation(observation, options.maxBytes);
    if (bounded.truncated) {
      ctx.lease.semanticObservations?.clear();
      observation = boundSemanticObservation({ ...fullObservation, mode: "full", truncated: true, coverage: "partial", warnings: [...new Set([...fullObservation.warnings, "diff_byte_budget_exhausted"])] }, options.maxBytes);
    } else observation = bounded;
  }
  requireValue(!options.annotate || Array.isArray(observation.annotations), "OUTPUT_TOO_LARGE", "The observation budget cannot retain the screenshot annotation legend.");
  return {...observation,...(image === undefined?{}:{screenshot:image})};
}
