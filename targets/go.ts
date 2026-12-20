// Optional build target. Compile a reviewed, straight-line decision without loading
// the author's module. A host supplies an authorized projection and a trusted clock.
import { createHash } from 'node:crypto';
import { stripTypeScriptTypes } from 'node:module';
import { parse, type AnyNode as Node } from 'acorn';
import {
  digestOf,
  effectiveInvariants,
  entityFields,
  modelDigest,
  type Definition,
  type Primitive,
  type SourceBinding,
} from '@jiaxu/modeling';
import { readModel } from '@jiaxu/modeling/compiler';

type Shape = Readonly<Record<string, Primitive>>;
type Kind = 'int' | 'bool' | 'text' | 'null';
type Term = { kind: Kind; go: string };
type EvalKind = Kind | 'nullable_link';
type EvalTerm = {
  kind: EvalKind;
  go: string;
  edge?: string;
  whenTrue: ReadonlySet<string>;
  whenFalse: ReadonlySet<string>;
};
type LinkMeta = {
  edge: string;
  goName: string;
  structName: string;
  targetType: string;
  nullable: boolean;
  entityField?: string;
  fields: Map<string, Term>;
  goFields: Map<string, string>;
};
type CollectionMeta = {
  key: string;
  goName: string;
  colStructName: string;
  itemStructName: string;
  itemType: string;
  viaField: string;
  viaGo: string;
  entityField?: string;
  intFields: Map<string, string>;
  goFields: Map<string, string>;
};

const fail = (message: string): never => {
  throw Error('Unsupported Go target: ' + message);
};
const quote = (s: string) => JSON.stringify(s).replaceAll('\uFEFF', '\\uFEFF');
const name = (key: string) =>
  key
    .split('_')
    .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
    .join('');
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const identifier = (n: Node | undefined, id: string) => n?.type === 'Identifier' && n.name === id;
const withItem = (set: ReadonlySet<string>, item: string): ReadonlySet<string> =>
  set.has(item) ? set : new Set([...set, item]);
const intersect = (a: ReadonlySet<string>, b: ReadonlySet<string>): ReadonlySet<string> =>
  new Set([...a].filter((x) => b.has(x)));

function fields(n: Node): Map<string, Node> {
  if (n.type !== 'ObjectExpression' && n.type !== 'ObjectPattern') throw Error('Expected an object literal');
  const out = new Map<string, Node>();
  for (const p of n.properties) {
    if (
      p.type !== 'Property' ||
      p.computed ||
      p.method ||
      p.shorthand ||
      p.kind !== 'init' ||
      p.key.type !== 'Identifier' ||
      out.has(p.key.name)
    )
      throw Error('Expected unique, explicit keys');
    out.set(p.key.name, p.value);
  }
  return out;
}

function text(n?: Node) {
  if (
    n?.type !== 'Literal' ||
    typeof n.value !== 'string' ||
    !n.value.trim() ||
    /[\uD800-\uDFFF\0]/u.test(n.value)
  )
    throw Error('Expected nonempty literal text');
  return n.value;
}

function exact(input: Map<string, Node>, keys: string[]) {
  if (input.size !== keys.length || keys.some((k) => !input.has(k))) fail('incorrect return shape');
}

export function compileGo(source: string, rule: string, decisionKey?: string) {
  const model = readModel(source);
  let key: string;
  let d: Definition;
  if (decisionKey !== undefined) {
    if (!Object.hasOwn(model.decisions, decisionKey)) fail('missing decision ' + decisionKey);
    key = decisionKey;
    d = model.decisions[decisionKey]!;
  } else {
    const entries = Object.entries(model.decisions);
    if (entries.length !== 1) fail('expected one decision or explicit decisionKey');
    [key, d] = entries[0]!;
  }

  const allSubjectFields = model.objects[d.on]!;
  const subjectScopes = entityFields(allSubjectFields);
  const via = d.via ?? [];
  const viaSet = new Set(via);
  const collections = d.collections ?? {};
  const collectionKeys = Object.keys(collections).sort();
  const hasCollections = collectionKeys.length > 0;
  const projectedSubjectKeys = d.select ? d.select[d.on]! : Object.keys(allSubjectFields);

  const types = new Map<string, Term>();
  const subjectFieldsMeta: { key: string; goName: string; kind: 'int' | 'bool' }[] = [];
  const declarations: string[] = [];
  const used = new Set<string>([
    ...(via.length > 0 ? ['Links'] : []),
    ...(hasCollections ? ['ID', 'Collections'] : []),
  ]);
  const subjectChecks: string[] = [];

  if (hasCollections) {
    declarations.push('ID int64 `json:"id"`');
    subjectChecks.push('!safeInt(s.ID)', 's.ID <= 0');
    types.set('id', { kind: 'int', go: 'float64(s.ID)' });
  }

  for (const k of projectedSubjectKeys) {
    if (viaSet.has(k)) continue;
    const f = allSubjectFields[k]!;
    const goName = name(k);
    if (!('type' in f) || f.nullable || (f.type !== 'int' && f.type !== 'bool') || used.has(goName))
      throw Error('Expected unique non-null integer or boolean input: ' + k);
    used.add(goName);
    const field = 's.' + goName;
    // Integers are evaluated as IEEE 754 doubles, exactly as the TS rule evaluates them.
    types.set(k, { kind: f.type, go: f.type === 'int' ? 'float64(' + field + ')' : field });
    subjectFieldsMeta.push({ key: k, goName, kind: f.type });
    declarations.push(goName + ' ' + (f.type === 'bool' ? 'bool' : 'int64') + ' `json:"' + k + '"`');
    if (f.type === 'int') {
      subjectChecks.push('!safeInt(' + field + ')');
      if (subjectScopes.has(k)) subjectChecks.push(field + ' <= 0');
    }
  }
  if (via.length > 0) {
    declarations.push('Links Links `json:"links"`');
  }
  if (hasCollections) {
    declarations.push('Collections Collections `json:"collections"`');
  }

  const linksMeta = new Map<string, LinkMeta>();
  const usedLinkNames = new Set<string>();
  const linksStructFields: string[] = [];
  const linkStructDecls: string[] = [];
  const linkValidationStatements: string[] = [];
  let usesNeedRefuse = false;

  for (const edge of via) {
    const refField = allSubjectFields[edge]!;
    if (!('ref' in refField)) return fail('expected reference field ' + edge);
    const targetType = refField.ref;
    const nullable = Boolean(refField.nullable);
    const edgeGo = name(edge);
    if (usedLinkNames.has(edgeGo)) throw Error('Expected unique link input: ' + edge);
    usedLinkNames.add(edgeGo);
    const structName = edgeGo + 'Link';
    const allTargetFields = model.objects[targetType]!;
    const targetScopes = entityFields(allTargetFields);
    const projectedTargetKeys = d.select ? d.select[targetType]! : Object.keys(allTargetFields);

    const structFields: string[] = ['ID int64 `json:"id"`', 'Revision string `json:"revision"`'];
    const usedTargetFields = new Set<string>(['ID', 'Revision']);
    const accessPrefix = 's.Links.' + edgeGo;
    const fieldTerms = new Map<string, Term>([
      ['id', { kind: 'int', go: 'float64(' + accessPrefix + '.ID)' }],
      ['revision', { kind: 'text', go: accessPrefix + '.Revision' }],
    ]);
    const goFields = new Map<string, string>();
    const linkChecks: string[] = [
      '!safeInt(' + accessPrefix + '.ID)',
      accessPrefix + '.ID <= 0',
      '!validRevision(' + accessPrefix + '.Revision)',
    ];

    for (const tk of projectedTargetKeys) {
      const tf = allTargetFields[tk]!;
      const tGo = name(tk);
      if (hasCollections && 'ref' in tf && !tf.nullable && tf.ref === d.on && !usedTargetFields.has(tGo)) {
        usedTargetFields.add(tGo);
        goFields.set(tk, tGo);
        const access = accessPrefix + '.' + tGo;
        fieldTerms.set(tk, { kind: 'int', go: 'float64(' + access + ')' });
        structFields.push(tGo + ' int64 `json:"' + tk + '"`');
        linkChecks.push('!safeInt(' + access + ')', access + ' <= 0');
        continue;
      }
      if (!('type' in tf) || tf.nullable || (tf.type !== 'int' && tf.type !== 'bool') || usedTargetFields.has(tGo))
        throw Error('Expected unique non-null integer or boolean input: ' + targetType + '.' + tk);
      usedTargetFields.add(tGo);
      goFields.set(tk, tGo);
      const access = accessPrefix + '.' + tGo;
      fieldTerms.set(tk, { kind: tf.type, go: tf.type === 'int' ? 'float64(' + access + ')' : access });
      structFields.push(tGo + ' ' + (tf.type === 'bool' ? 'bool' : 'int64') + ' `json:"' + tk + '"`');
      if (tf.type === 'int') {
        linkChecks.push('!safeInt(' + access + ')');
        if (targetScopes.has(tk)) linkChecks.push(access + ' <= 0');
      }
    }

    linksStructFields.push(edgeGo + ' *' + structName + ' `json:"' + edge + '"`');
    linkStructDecls.push('type ' + structName + ' struct {', ...structFields, '}');

    if (!nullable) {
      usesNeedRefuse = true;
      linkValidationStatements.push(
        'if ' + accessPrefix + ' == nil { return needRefuse("missing_reference") }',
      );
      linkValidationStatements.push(
        'if ' + linkChecks.join(' || ') + ' { return refuse("invalid_reference_shape") }',
      );
    } else {
      linkValidationStatements.push(
        'if ' +
          accessPrefix +
          ' != nil && (' +
          linkChecks.join(' || ') +
          ') { return refuse("invalid_reference_shape") }',
      );
    }

    const isSharedTarget = model.shared?.includes(targetType) === true;
    for (const prior of linksMeta.values()) {
      if (prior.targetType !== targetType) continue;
      let scopeCond = '';
      if (!isSharedTarget) {
        if (!prior.entityField && !refField.entityField) {
          scopeCond = '';
        } else if (prior.entityField && refField.entityField) {
          if (prior.entityField !== refField.entityField) {
            scopeCond = ' && s.' + name(prior.entityField) + ' == s.' + name(refField.entityField);
          }
        } else {
          continue;
        }
      }
      usesNeedRefuse = true;
      const priorAccess = 's.Links.' + prior.goName;
      const priorCheck = prior.nullable ? priorAccess + ' != nil && ' : '';
      const currCheck = nullable ? accessPrefix + ' != nil && ' : '';
      linkValidationStatements.push(
        'if ' +
          priorCheck +
          currCheck +
          priorAccess +
          '.ID == ' +
          accessPrefix +
          '.ID' +
          scopeCond +
          ' && ' +
          prior.structName +
          '(*' +
          accessPrefix +
          ') != *' +
          priorAccess +
          ' { return needRefuse("conflicting_evidence") }',
      );
    }

    linksMeta.set(edge, {
      edge,
      goName: edgeGo,
      structName,
      targetType,
      nullable,
      ...(refField.entityField ? { entityField: refField.entityField } : {}),
      fields: fieldTerms,
      goFields,
    });
  }

  const collectionsMeta = new Map<string, CollectionMeta>();
  const usedCollectionNames = new Set<string>();
  const collectionsStructFields: string[] = [];
  const collectionStructDecls: string[] = [];
  const collectionValidationStatements: string[] = [];

  if (hasCollections) {
    usesNeedRefuse = true;
    const nilChecks: string[] = [];
    const itemValidationBlocks: string[] = [];
    const completenessChecks: string[] = [];

    for (const colKey of collectionKeys) {
      const spec = collections[colKey]!;
      const itemType = spec.of;
      const viaField = spec.via;
      const colGo = name(colKey);
      if (usedCollectionNames.has(colGo)) throw Error('Expected unique collection input: ' + colKey);
      usedCollectionNames.add(colGo);
      const colStructName = colGo + 'Collection';
      const itemStructName = colGo + 'Item';
      const allItemFields = model.objects[itemType]!;
      const backRef = allItemFields[viaField]!;
      if (!('ref' in backRef) || backRef.ref !== d.on)
        return fail('expected collection reference back to ' + d.on + ': ' + itemType + '.' + viaField);
      const itemScopes = entityFields(allItemFields);
      const projectedItemKeys = d.select ? d.select[itemType]! : Object.keys(allItemFields);

      const itemStructFields: string[] = ['ID int64 `json:"id"`', 'Revision string `json:"revision"`'];
      const usedItemFields = new Set<string>(['ID', 'Revision']);
      const intFields = new Map<string, string>();
      const goFields = new Map<string, string>();
      const itemChecks: string[] = [
        '!safeInt(item.ID)',
        'item.ID <= 0',
        '!validRevision(item.Revision)',
      ];
      const viaGo = name(viaField);

      for (const ik of projectedItemKeys) {
        const tf = allItemFields[ik]!;
        const iGo = name(ik);
        if (usedItemFields.has(iGo))
          throw Error('Expected unique collection item field: ' + itemType + '.' + ik);
        if (ik === viaField) {
          usedItemFields.add(iGo);
          goFields.set(ik, iGo);
          itemStructFields.push(iGo + ' int64 `json:"' + ik + '"`');
          itemChecks.push('item.' + iGo + ' != s.ID');
          continue;
        }
        if ('ref' in tf && !tf.nullable && tf.ref === d.on) {
          usedItemFields.add(iGo);
          goFields.set(ik, iGo);
          itemStructFields.push(iGo + ' int64 `json:"' + ik + '"`');
          itemChecks.push('!safeInt(item.' + iGo + ')', 'item.' + iGo + ' <= 0');
          continue;
        }
        if (!('type' in tf) || tf.nullable || (tf.type !== 'int' && tf.type !== 'bool'))
          throw Error('Expected unique non-null integer or boolean input: ' + itemType + '.' + ik);
        usedItemFields.add(iGo);
        goFields.set(ik, iGo);
        itemStructFields.push(iGo + ' ' + (tf.type === 'bool' ? 'bool' : 'int64') + ' `json:"' + ik + '"`');
        if (tf.type === 'int') {
          intFields.set(ik, iGo);
          itemChecks.push('!safeInt(item.' + iGo + ')');
          if (itemScopes.has(ik)) itemChecks.push('item.' + iGo + ' <= 0');
        }
      }

      collectionsStructFields.push(colGo + ' *' + colStructName + ' `json:"' + colKey + '"`');
      collectionStructDecls.push(
        'type ' + colStructName + ' struct {',
        'Complete bool `json:"complete"`',
        'Items []' + itemStructName + ' `json:"items"`',
        '}',
        'type ' + itemStructName + ' struct {',
        ...itemStructFields,
        '}',
      );

      const colAccess = 's.Collections.' + colGo;
      nilChecks.push(colAccess + ' == nil', colAccess + '.Items == nil');
      completenessChecks.push('!' + colAccess + '.Complete');

      const conflictChecks: string[] = [];
      if (itemType === d.on) {
        const subjectDiffs = subjectFieldsMeta
          .filter((f) => goFields.has(f.key))
          .map((f) => 'item.' + goFields.get(f.key)! + ' != s.' + f.goName);
        if (subjectDiffs.length > 0) {
          conflictChecks.push(
            'if item.ID == s.ID && (' +
              subjectDiffs.join(' || ') +
              ') { return needRefuse("conflicting_evidence") }',
          );
        }
      }

      const isSharedItem = model.shared?.includes(itemType) === true;
      for (const priorLink of linksMeta.values()) {
        if (priorLink.targetType !== itemType) continue;
        if (!isSharedItem && (Boolean(priorLink.entityField) || Boolean(backRef.entityField))) continue;
        const linkAccess = 's.Links.' + priorLink.goName;
        const linkGuard = priorLink.nullable ? linkAccess + ' != nil && ' : '';
        const fieldDiffs = ['item.Revision != ' + linkAccess + '.Revision'];
        for (const [fk, lGo] of priorLink.goFields.entries()) {
          const iGo = goFields.get(fk);
          if (iGo) fieldDiffs.push('item.' + iGo + ' != ' + linkAccess + '.' + lGo);
        }
        conflictChecks.push(
          'if ' +
            linkGuard +
            linkAccess +
            '.ID == item.ID && (' +
            fieldDiffs.join(' || ') +
            ') { return needRefuse("conflicting_evidence") }',
        );
      }

      conflictChecks.push(
        'for j := 0; j < i; j++ {',
        'prior := ' + colAccess + '.Items[j]',
        'if prior.ID == item.ID {',
        'if prior != item { return needRefuse("conflicting_evidence") }',
        'return refuse("invalid_reference_shape")',
        '}',
        '}',
      );

      for (const priorCol of collectionsMeta.values()) {
        if (priorCol.itemType !== itemType) continue;
        if (!isSharedItem && (Boolean(priorCol.entityField) || Boolean(backRef.entityField))) continue;
        conflictChecks.push(
          'for _, prior := range s.Collections.' + priorCol.goName + '.Items {',
          'if prior.ID == item.ID && ' + priorCol.itemStructName + '(item) != prior {',
          'return needRefuse("conflicting_evidence")',
          '}',
          '}',
        );
      }

      itemValidationBlocks.push(
        'for i, item := range ' + colAccess + '.Items {',
        'if ' + itemChecks.join(' || ') + ' { return refuse("invalid_reference_shape") }',
        ...conflictChecks,
        '}',
      );

      collectionsMeta.set(colKey, {
        key: colKey,
        goName: colGo,
        colStructName,
        itemStructName,
        itemType,
        viaField,
        viaGo,
        ...(backRef.entityField ? { entityField: backRef.entityField } : {}),
        intFields,
        goFields,
      });
    }

    collectionValidationStatements.push(
      'if ' + nilChecks.join(' || ') + ' { return refuse("invalid_reference_shape") }',
      ...itemValidationBlocks,
      'if ' + completenessChecks.join(' || ') + ' { return needRefuse("incomplete_set") }',
    );
  }

  const rawBody = parse(stripTypeScriptTypes(rule), { ecmaVersion: 'latest', sourceType: 'module' }).body.filter(
    (n) => n.type !== 'EmptyStatement',
  );
  const importedHelpers = new Set<string>();
  let item: Node | undefined;
  for (const stmt of rawBody) {
    if (stmt.type === 'ImportDeclaration') {
      if (
        item !== undefined ||
        stmt.source.type !== 'Literal' ||
        stmt.source.value !== '@jiaxu/modeling' ||
        !stmt.specifiers.length
      )
        throw Error('Expected only count or sum helper imports from @jiaxu/modeling');
      for (const sp of stmt.specifiers) {
        if (
          sp.type !== 'ImportSpecifier' ||
          sp.imported.type !== 'Identifier' ||
          sp.local.type !== 'Identifier' ||
          sp.imported.name !== sp.local.name ||
          (sp.local.name !== 'count' && sp.local.name !== 'sum') ||
          importedHelpers.has(sp.local.name)
        )
          throw Error('Unsupported import specifier in Go rule');
        importedHelpers.add(sp.local.name);
      }
    } else if (item === undefined) {
      item = stmt;
    } else {
      throw Error('Expected one exported const rule');
    }
  }
  if (
    item?.type !== 'ExportNamedDeclaration' ||
    item.declaration?.type !== 'VariableDeclaration' ||
    item.declaration.kind !== 'const' ||
    item.declaration.declarations.length !== 1
  )
    throw Error('Expected one exported const rule');
  const decl = item.declaration.declarations[0]!;
  const fn = decl.init;
  if (
    !identifier(decl.id, key) ||
    fn?.type !== 'ArrowFunctionExpression' ||
    fn.async ||
    fn.body.type !== 'BlockStatement' ||
    fn.params.length !== 2 ||
    fn.params[0]?.type !== 'ObjectPattern' ||
    !identifier(fn.params[1], 'nowUs')
  )
    throw Error('Expected named decision with ({ subject: s, links?: l, collections?: c }, nowUs)');
  const arg = fields(fn.params[0]);
  if (!identifier(arg.get('subject'), 's')) fail('subject binding');
  const hasLinks = arg.has('links');
  if (hasLinks && !identifier(arg.get('links'), 'l')) fail('links binding');
  const hasCollectionsParam = arg.has('collections');
  if (hasCollectionsParam && !identifier(arg.get('collections'), 'c')) fail('collections binding');
  if (hasCollectionsParam && !hasCollections) fail('collections binding without declared collections');
  if (arg.size !== 1 + (hasLinks ? 1 : 0) + (hasCollectionsParam ? 1 : 0)) fail('parameter binding');

  const invariants = effectiveInvariants(model, d);
  const locals = new Map<string, Term>([['nowUs', { kind: 'int', go: 'float64(nowUs)' }]]);
  const initialNonNull: ReadonlySet<string> = new Set(
    [...linksMeta.values()].filter((m) => !m.nullable).map((m) => m.edge),
  );
  // Integer locals may leave the safe range. TS then fails the output check, so Go does too.
  const computed = new Set<string>();

  function expr(
    n: Node,
    arithmetic = false,
    scope = locals,
    nonNull: ReadonlySet<string> = initialNonNull,
  ): EvalTerm {
    const plain = (t: Term): EvalTerm => ({ ...t, whenTrue: nonNull, whenFalse: nonNull });
    switch (n.type) {
      case 'Literal':
        if (n.value === null) return plain({ kind: 'null', go: 'nil' });
        if (typeof n.value === 'string') {
          if (/[\uD800-\uDFFF\0]/u.test(n.value)) throw Error('Invalid literal text');
          return plain({ kind: 'text', go: quote(n.value) });
        }
        if (typeof n.value === 'boolean') return plain({ kind: 'bool', go: String(n.value) });
        if (
          typeof n.value === 'number' &&
          Number.isSafeInteger(n.value) &&
          /^(0|[1-9][0-9]*)$/.test(n.raw ?? '')
        )
          return plain({ kind: 'int', go: 'float64(' + n.value + ')' });
        return fail('numeric literal');
      case 'MemberExpression':
        if (!n.computed && !n.optional && n.property.type === 'Identifier') {
          if (identifier(n.object, 's')) {
            return plain(types.get(n.property.name) ?? fail('unknown projection field'));
          }
          if (hasLinks && identifier(n.object, 'l')) {
            const edge = n.property.name;
            const meta = linksMeta.get(edge) ?? fail('unknown link ' + edge);
            if (!meta.nullable) fail('non-nullable link ' + edge + ' must be accessed via a field');
            return {
              kind: 'nullable_link',
              go: 's.Links.' + meta.goName,
              edge,
              whenTrue: nonNull,
              whenFalse: nonNull,
            };
          }
          if (
            n.object.type === 'MemberExpression' &&
            !n.object.computed &&
            !n.object.optional &&
            hasLinks &&
            identifier(n.object.object, 'l') &&
            n.object.property.type === 'Identifier'
          ) {
            const edge = n.object.property.name;
            const meta = linksMeta.get(edge) ?? fail('unknown link ' + edge);
            if (!nonNull.has(edge)) fail('nullable link ' + edge + ' must be checked for null before access');
            const fieldTerm = meta.fields.get(n.property.name) ?? fail('unknown link field ' + edge + '.' + n.property.name);
            return plain(fieldTerm);
          }
        }
        return fail('property access');
      case 'Identifier':
        return plain(scope.get(n.name) ?? fail('free variable'));
      case 'UnaryExpression': {
        const a = expr(n.argument, false, scope, nonNull);
        if (n.operator !== '!' || a.kind !== 'bool') fail('negation');
        return { kind: 'bool', go: '!(' + a.go + ')', whenTrue: a.whenFalse, whenFalse: a.whenTrue };
      }
      case 'LogicalExpression': {
        const op = n.operator;
        if (op === '&&') {
          const a = expr(n.left, false, scope, nonNull);
          if (a.kind !== 'bool') fail('operand mismatch');
          const b = expr(n.right, false, scope, a.whenTrue);
          if (b.kind !== 'bool') fail('operand mismatch');
          return {
            kind: 'bool',
            go: '(' + a.go + ' && ' + b.go + ')',
            whenTrue: b.whenTrue,
            whenFalse: intersect(a.whenFalse, b.whenFalse),
          };
        }
        if (op === '||') {
          const a = expr(n.left, false, scope, nonNull);
          if (a.kind !== 'bool') fail('operand mismatch');
          const b = expr(n.right, false, scope, a.whenFalse);
          if (b.kind !== 'bool') fail('operand mismatch');
          return {
            kind: 'bool',
            go: '(' + a.go + ' || ' + b.go + ')',
            whenTrue: intersect(a.whenTrue, b.whenTrue),
            whenFalse: b.whenFalse,
          };
        }
        return fail('operator ' + op);
      }
      case 'BinaryExpression': {
        const a = expr(n.left, false, scope, nonNull),
          b = expr(n.right, false, scope, nonNull),
          op = n.operator;
        if ((a.kind === 'nullable_link' && b.kind === 'null') || (a.kind === 'null' && b.kind === 'nullable_link')) {
          if (op !== '===' && op !== '!==') fail('operator ' + op);
          const linkTerm = a.kind === 'nullable_link' ? a : b;
          const edge = linkTerm.edge!;
          const isNullCheck = op === '===';
          return {
            kind: 'bool',
            go: '(' + linkTerm.go + (isNullCheck ? ' == nil' : ' != nil') + ')',
            whenTrue: isNullCheck ? nonNull : withItem(nonNull, edge),
            whenFalse: isNullCheck ? withItem(nonNull, edge) : nonNull,
          };
        }
        if (a.kind !== b.kind || a.kind === 'nullable_link') fail('operand mismatch');
        const code = '(' + a.go + ' ' + (op === '===' ? '==' : op === '!==' ? '!=' : op) + ' ' + b.go + ')';
        if (a.kind === 'int' && arithmetic && (op === '+' || op === '-')) return plain({ kind: 'int', go: code });
        if (
          (a.kind === 'int' && ['<', '<=', '>', '>=', '===', '!=='].includes(op)) ||
          (a.kind === 'bool' && ['===', '!=='].includes(op))
        )
          return plain({ kind: 'bool', go: code });
        return fail('operator ' + op + ' (bind arithmetic to a const)');
      }
      default:
        return fail(n.type);
    }
  }

  // Translate one declared payload. Integer values leave as int64 after the same safe-integer
  // check the TS output validator applies.
  function payload(
    shape: Shape,
    n: Node,
    params: boolean,
    checks: Set<string>,
    scope: Map<string, Term>,
    nonNull: ReadonlySet<string>,
  ) {
    const values = fields(n);
    exact(values, Object.keys(shape));
    const floats = new Map<string, string>();
    const entries = new Map(
      Object.entries(shape).map(([k, f]) => {
        const val = expr(values.get(k)!, false, scope, nonNull);
        if ((val.kind !== f.type && !(f.nullable && val.kind === 'null')) || (params && f.type === 'text'))
          fail('output field ' + k);
        if (val.kind !== 'int') return [k, val.go];
        if (computed.has(val.go)) checks.add(val.go);
        floats.set(k, val.go);
        return [k, 'int64(' + val.go + ')'];
      }),
    );
    return { entries, floats };
  }
  const literal = (entries: Iterable<[string, string]>) =>
    'map[string]any{' + [...entries].map(([k, v]) => quote(k) + ': ' + v).join(', ') + '}';

  function result(n: Node, scope = locals, nonNull: ReadonlySet<string> = initialNonNull) {
    if (n.type !== 'ReturnStatement' || !n.argument) throw Error('Expected direct return');
    const v = fields(n.argument),
      kind = text(v.get('kind')),
      reason = text(v.get('reason'));
    const checks = new Set<string>();
    const lines: string[] = [];
    let output: string;
    if (kind === 'propose') {
      exact(v, ['kind', 'intent', 'params', 'reason']);
      const intent = text(v.get('intent'));
      if (!d.intents || !Object.hasOwn(d.intents, intent)) throw Error('Unknown intent');
      const { entries: params, floats: paramFloats } = payload(
        d.intents[intent]!,
        v.get('params')!,
        true,
        checks,
        scope,
        nonNull,
      );
      output = 'Intent:' + quote(intent) + ', Params:' + literal(params);
      const transition = d.transitions?.[intent];
      if (transition) {
        const hasDelta = Object.values(transition).some((spec) => typeof spec !== 'string');
        if (!hasDelta && !invariants) {
          // A direct change without post-state invariants reuses the parameter's translation.
          output += ', Changes:' + literal(Object.entries(transition).map(([k, p]) => [k, params.get(p as string)!]));
        } else {
          if (checks.size) {
            lines.push('if ' + [...checks].map((c) => '!safe(' + c + ')').join(' || ') + ' { return refuse("invalid_result") }');
            checks.clear();
          }
          const changes: [string, string][] = [];
          for (const [field, spec] of Object.entries(transition)) {
            if (typeof spec === 'string') {
              const val = params.get(spec)!;
              if (types.get(field)!.kind === 'int') {
                lines.push('n_' + field + ' := ' + val);
                changes.push([field, 'n_' + field]);
              } else {
                changes.push([field, val]);
              }
            } else {
              const param = 'add' in spec ? spec.add : spec.sub;
              const op = 'add' in spec ? '+' : '-';
              lines.push('c_' + field + ' := (' + types.get(field)!.go + ' ' + op + ' ' + paramFloats.get(param)! + ')');
              lines.push('if !safe(c_' + field + ') { return refuse("invalid_result") }');
              lines.push('n_' + field + ' := int64(c_' + field + ')');
              changes.push([field, 'n_' + field]);
            }
          }
          if (invariants) {
            const afterInt = (field: string) => (Object.hasOwn(transition, field) ? 'n_' + field : 's.' + name(field));
            if (invariants.nonNegative?.length) {
              lines.push(
                'if ' +
                  invariants.nonNegative.map((field) => afterInt(field) + ' < 0').join(' || ') +
                  ' { return refuse("invariant_violated") }',
              );
            }
            for (const group of invariants.conserve ?? []) {
              const beforeSum = '(sum128{})' + group.map((field) => '.add(s.' + name(field) + ')').join('');
              const afterSum = '(sum128{})' + group.map((field) => '.add(' + afterInt(field) + ')').join('');
              lines.push('if ' + beforeSum + ' != ' + afterSum + ' { return refuse("invariant_violated") }');
            }
            if (invariants.bounds) {
              const boundConds: string[] = [];
              for (const [field, bound] of Object.entries(invariants.bounds)) {
                const val = afterInt(field);
                if (bound.min !== undefined) boundConds.push(val + ' < ' + bound.min);
                if (bound.max !== undefined) boundConds.push(val + ' > ' + bound.max);
              }
              if (boundConds.length) {
                lines.push('if ' + boundConds.join(' || ') + ' { return refuse("invariant_violated") }');
              }
            }
          }
          output += ', Changes:' + literal(changes);
        }
      }
    } else if (kind === 'answer' && d.answer) {
      exact(v, ['kind', 'value', 'reason']);
      output = 'Value:' + literal(payload(d.answer, v.get('value')!, false, checks, scope, nonNull).entries);
    } else {
      exact(v, ['kind', 'code', 'reason']);
      const code = text(v.get('code'));
      if (
        !['answer', 'need', 'deny'].includes(kind) ||
        !/^[a-z][a-z0-9_]*$/.test(code) ||
        ['constructor', 'prototype'].includes(code)
      )
        fail('decision or code');
      if (kind === 'need' && d.needs) {
        if (!Object.hasOwn(d.needs, code)) fail('undeclared need code ' + code);
        const spec = d.needs[code]!;
        output =
          'Code:' +
          quote(code) +
          ', Missing:[]string{' +
          spec.missing.map(quote).join(', ') +
          '}, SuppliedBy:' +
          quote(spec.suppliedBy);
      } else {
        output = 'Code:' + quote(code);
      }
    }
    if (checks.size)
      lines.push('if ' + [...checks].map((c) => '!safe(' + c + ')').join(' || ') + ' { return refuse("invalid_result") }');
    lines.push('return Decision{Kind:' + quote(kind) + ',Reason:' + quote(reason) + ',' + output + '}');
    return lines.join('\n');
  }

  function compileCollectionAccess(arg: Node | undefined): CollectionMeta | undefined {
    if (
      arg?.type === 'MemberExpression' &&
      !arg.computed &&
      !arg.optional &&
      hasCollectionsParam &&
      identifier(arg.object, 'c') &&
      arg.property.type === 'Identifier'
    ) {
      return collectionsMeta.get(arg.property.name) ?? fail('unknown collection ' + arg.property.name);
    }
    return undefined;
  }

  function compileConst(n: Node, tag: string, scope: Map<string, Term>, nonNull: ReadonlySet<string>) {
    if (n.type !== 'VariableDeclaration' || n.kind !== 'const' || n.declarations.length !== 1)
      return fail('expected guard, constant or final return');
    const v = n.declarations[0]!;
    if (
      v.id.type !== 'Identifier' ||
      !v.init ||
      scope.has(v.id.name) ||
      v.id.name === 's' ||
      (hasLinks && v.id.name === 'l') ||
      (hasCollectionsParam && v.id.name === 'c') ||
      importedHelpers.has(v.id.name)
    )
      throw Error('Expected fresh const');
    const go = 'v' + tag;
    if (v.init.type === 'CallExpression' && !v.init.optional) {
      if (identifier(v.init.callee, 'count') && !scope.has('count') && v.init.arguments.length === 1) {
        const col = compileCollectionAccess(v.init.arguments[0] as Node | undefined);
        if (!col) return fail('count expects c.<collection>');
        scope.set(v.id.name, { kind: 'int', go });
        computed.add(go);
        return go + ' := float64(len(s.Collections.' + col.goName + '.Items))';
      }
      if (identifier(v.init.callee, 'sum') && !scope.has('sum') && v.init.arguments.length === 2) {
        const col = compileCollectionAccess(v.init.arguments[0] as Node | undefined);
        const fieldArg = v.init.arguments[1] as Node | undefined;
        if (!col || fieldArg?.type !== 'Literal' || typeof fieldArg.value !== 'string')
          return fail('sum expects (c.<collection>, "<intField>")');
        const fieldGo =
          col.intFields.get(fieldArg.value) ??
          fail('unknown collection integer field ' + col.key + '.' + fieldArg.value);
        scope.set(v.id.name, { kind: 'int', go });
        computed.add(go);
        return [
          'var ' + go + ' float64',
          'for _, item := range s.Collections.' + col.goName + '.Items {',
          go + ' = ' + go + ' + float64(item.' + fieldGo + ')',
          'if !safe(' + go + ') { return refuse("invalid_result") }',
          '}',
        ].join('\n');
      }
    }
    const value = expr(v.init, true, scope, nonNull);
    if (value.kind !== 'int') return fail('integer locals only');
    scope.set(v.id.name, { kind: value.kind, go });
    computed.add(go);
    return go + ' := ' + value.go;
  }

  function compileBlock(
    nodes: Node[],
    prefix: string,
    scope: Map<string, Term>,
    startNonNull: ReadonlySet<string>,
  ): string[] {
    const steps = nodes.filter((n) => n.type !== 'EmptyStatement');
    if (steps.at(-1)?.type !== 'ReturnStatement') fail('missing final return');
    const out: string[] = [];
    let nonNull = startNonNull;
    for (const [i, n] of steps.entries()) {
      const tag = prefix + i;
      if (n.type === 'VariableDeclaration' && n.kind === 'const' && n.declarations.length === 1) {
        out.push(compileConst(n, tag, scope, nonNull));
      } else if (n.type === 'IfStatement' && !n.alternate) {
        const cond = expr(n.test, false, scope, nonNull);
        if (cond.kind !== 'bool') fail('boolean guard');
        if (n.consequent.type === 'BlockStatement') {
          const branchLines = compileBlock(n.consequent.body, tag + '_', new Map(scope), cond.whenTrue);
          out.push('if ' + cond.go + ' {\n' + branchLines.join('\n') + '\n}');
        } else {
          out.push('if ' + cond.go + ' { ' + result(n.consequent, scope, cond.whenTrue) + ' }');
        }
        // Every consequent returns, so falling through proves the condition was false.
        nonNull = cond.whenFalse;
      } else if (i === steps.length - 1) {
        out.push(result(n, scope, nonNull));
      } else {
        fail('expected guard, constant or final return');
      }
    }
    return out;
  }

  // The same refusals preview() gives before it calls the rule.
  const statements = ['if !safeInt(nowUs) { return refuse("not_authorized") }'];
  if (subjectChecks.length)
    statements.push('if ' + subjectChecks.join(' || ') + ' { return refuse("invalid_subject_shape") }');
  statements.push(...linkValidationStatements);
  statements.push(...collectionValidationStatements);
  statements.push(...compileBlock(fn.body.body, '', locals, initialNonNull));

  // Compile the model's assignments once. Each call starts with a value copy
  // and can only apply changes returned by its own invocation of Decide.
  const cloneLinks = [
    ...[...linksMeta.values()].flatMap((m) => [
      'if s.Links.' + m.goName + ' != nil {',
      'cp_' + m.edge + ' := *s.Links.' + m.goName,
      's.Links.' + m.goName + ' = &cp_' + m.edge,
      '}',
    ]),
    ...[...collectionsMeta.values()].flatMap((m) => [
      'if s.Collections.' + m.goName + ' != nil {',
      'cp_col_' + m.key + ' := *s.Collections.' + m.goName,
      'if cp_col_' + m.key + '.Items != nil {',
      'items_' + m.key + ' := make([]' + m.itemStructName + ', len(cp_col_' + m.key + '.Items))',
      'copy(items_' + m.key + ', cp_col_' + m.key + '.Items)',
      'cp_col_' + m.key + '.Items = items_' + m.key,
      '}',
      's.Collections.' + m.goName + ' = &cp_col_' + m.key,
      '}',
    ]),
  ];
  const stepsForIntent = Object.entries(d.transitions ?? {}).flatMap(([intent, patch]) => [
    'case ' + quote(intent) + ':',
    ...Object.keys(patch).map((field) => {
      const type = types.get(field)!.kind === 'int' ? 'int64' : 'bool';
      return 's.' + name(field) + ' = decision.Changes[' + quote(field) + '].(' + type + ')';
    }),
  ]);
  const hasConserve = Boolean(invariants?.conserve?.length && Object.keys(d.transitions ?? {}).length);
  const hasSubjectInt = subjectFieldsMeta.some((f) => f.kind === 'int');
  const reconcileLines =
    subjectFieldsMeta.length === 0
      ? ['return Reconciliation{Matched: true}']
      : [
          'var drifts []FieldDrift',
          ...subjectFieldsMeta.flatMap((f) => {
            const p = 'predicted.' + f.goName;
            const o = 'observed.' + f.goName;
            const deltaPart = f.kind === 'int' ? ', Delta: intDelta(' + p + ', ' + o + ')' : '';
            return [
              'if ' + p + ' != ' + o + ' {',
              'drifts = append(drifts, FieldDrift{Field: ' +
                quote(f.key) +
                ', Predicted: ' +
                p +
                ', Observed: ' +
                o +
                deltaPart +
                '})',
              '}',
            ];
          }),
          'return Reconciliation{Matched: len(drifts) == 0, Drifts: drifts}',
        ];

  const program = [
    'type Input struct {',
    ...declarations,
    '}',
    ...(via.length > 0 ? ['type Links struct {', ...linksStructFields, '}', ...linkStructDecls] : []),
    ...(hasCollections
      ? ['type Collections struct {', ...collectionsStructFields, '}', ...collectionStructDecls]
      : []),
    'type Decision struct {',
    'Kind string `json:"kind"`',
    'Reason string `json:"reason"`',
    'Code string `json:"code,omitempty"`',
    'Missing []string `json:"missing,omitempty"`',
    'SuppliedBy string `json:"suppliedBy,omitempty"`',
    'Intent string `json:"intent,omitempty"`',
    'Value map[string]any `json:"value,omitempty"`',
    'Params map[string]any `json:"params,omitzero"`',
    '// Changes is the subject state this proposal predicts. It is not a write: a host',
    '// reloads the facts and decides again inside its own transaction before changing anything.',
    'Changes map[string]any `json:"changes,omitzero"`',
    '}',
    'type StepOutcome struct {',
    'Step int `json:"step"`',
    'NowUs int64 `json:"nowUs"`',
    'Hypothetical bool `json:"hypothetical"`',
    'Next Input `json:"next"`',
    'Decision Decision `json:"decision"`',
    '}',
    'type FieldDrift struct {',
    'Field string `json:"field"`',
    'Predicted any `json:"predicted"`',
    'Observed any `json:"observed"`',
    'Delta *int64 `json:"delta,omitempty"`',
    '}',
    'type Reconciliation struct {',
    'Matched bool `json:"matched"`',
    'Drifts []FieldDrift `json:"drifts,omitempty"`',
    '}',
    ...(hasConserve
      ? [
          'type sum128 struct {',
          'hi int64',
          'lo uint64',
          '}',
          'func (s sum128) add(x int64) sum128 {',
          'ux := uint64(x)',
          'lo := s.lo + ux',
          'var carry int64',
          'if lo < s.lo {',
          'carry = 1',
          '}',
          'return sum128{hi: s.hi + (x >> 63) + carry, lo: lo}',
          '}',
        ]
      : []),
    'func safeInt(x int64) bool { return x >= -9007199254740991 && x <= 9007199254740991 }',
    'func safe(x float64) bool { return x >= -9007199254740991 && x <= 9007199254740991 && float64(int64(x)) == x }',
    'func refuse(code string) Decision { return Decision{Kind: "deny", Code: code, Reason: code} }',
    ...(usesNeedRefuse
      ? ['func needRefuse(code string) Decision { return Decision{Kind: "need", Code: code, Reason: code} }']
      : []),
    ...(via.length > 0 || hasCollections
      ? [
          'func validRevision(s string) bool {',
          'nonSpace := false',
          'for _, r := range s {',
          'if r == 0 {',
          'return false',
          '}',
          'switch r {',
          "case ' ', '\\t', '\\n', '\\r', '\\v', '\\f', '\\u00a0', '\\u1680', '\\u2028', '\\u2029', '\\u202f', '\\u205f', '\\u3000', '\\ufeff':",
          'default:',
          "if r < '\\u2000' || r > '\\u200a' {",
          'nonSpace = true',
          '}',
          '}',
          '}',
          'return nonSpace',
          '}',
        ]
      : []),
    ...(hasSubjectInt
      ? [
          'func intDelta(predicted, observed int64) *int64 {',
          'if !safeInt(predicted) || !safeInt(observed) {',
          'return nil',
          '}',
          'd := observed - predicted',
          'if !safeInt(d) {',
          'return nil',
          '}',
          'return &d',
          '}',
        ]
      : []),
    '// Decide evaluates additions, subtractions and comparisons as IEEE 754 doubles, step by step,',
    '// exactly as JavaScript evaluates the TS rule, so both give the same decision for every input.',
    'func Decide(s Input, nowUs int64) Decision {',
    ...statements,
    '}',
    '// Step previews one isolated transition. Retain the baseline to compare alternative paths.',
    'func Step(s Input, nowUs int64) (Input, Decision) {',
    ...cloneLinks,
    'decision := Decide(s, nowUs)',
    ...(stepsForIntent.length
      ? ['if decision.Kind == "propose" {', 'switch decision.Intent {', ...stepsForIntent, '}', '}']
      : []),
    'return s, decision',
    '}',
    '// Simulate evaluates explicit timestamps step by step on a value copy and halts on answer, need or deny.',
    'func Simulate(s Input, clocksUs []int64) []StepOutcome {',
    'steps := make([]StepOutcome, 0, len(clocksUs))',
    'for i, nowUs := range clocksUs {',
    'var decision Decision',
    's, decision = Step(s, nowUs)',
    'steps = append(steps, StepOutcome{Step: i, NowUs: nowUs, Hypothetical: i > 0, Next: s, Decision: decision})',
    'if decision.Kind != "propose" {',
    'break',
    '}',
    '}',
    'return steps',
    '}',
    '// Reconcile compares a predicted subject state against an authoritative observed post-state.',
    'func Reconcile(predicted, observed Input) Reconciliation {',
    ...reconcileLines,
    '}',
    '',
  ].join('\n');
  const participatingTypes = new Set<string>([
    d.on,
    ...[...linksMeta.values()].map((m) => m.targetType),
    ...[...collectionsMeta.values()].map((m) => m.itemType),
  ]);
  const boundSources: Record<string, SourceBinding> = {};
  if (model.bindings) {
    for (const t of participatingTypes) {
      const b = model.bindings[t];
      if (!b) continue;
      const projKeys = d.select ? d.select[t]! : Object.keys(model.objects[t]!);
      boundSources[t] = {
        source: b.source,
        scope: b.scope,
        asOf: b.asOf,
        fields: Object.fromEntries(projKeys.map((k) => [k, b.fields[k]!])),
      };
    }
  }
  const manifest = {
    format: 1,
    decision: key,
    modelDigest: modelDigest(model),
    ruleDigest: sha(rule),
    timeUnit: 'us',
    target: 'go',
    programDigest: sha(program),
    ...(model.bindings
      ? {
          bindingsDigest: digestOf(model.bindings),
          ...(Object.keys(boundSources).length ? { bindings: boundSources } : {}),
        }
      : {}),
  };
  const digest = sha(JSON.stringify(manifest));
  const go =
    '// Code generated by Praxis. DO NOT EDIT.\npackage policy\n\nconst ArtifactDigest = "' +
    digest +
    '"\n' +
    program;
  return { go, manifest: { ...manifest, digest } };
}
