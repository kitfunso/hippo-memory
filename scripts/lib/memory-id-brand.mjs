import ts from 'typescript';

const { TypeFlags, ObjectFlags, SymbolFlags } = ts;

/** The MemoryId type `file` declares in the program; throws when it does not, since no check can run without it. */
export function memoryIdTypeIn(program, file) {
  const checker = program.getTypeChecker();
  const sf = program.getSourceFile(file);
  const module = sf && checker.getSymbolAtLocation(sf);
  const exported = module && checker.getExportsOfModule(module).find((s) => s.name === 'MemoryId');
  if (!exported) throw new Error(`${file} exports no MemoryId type, so the brand checks have nothing to look for`);
  return checker.getDeclaredTypeOfSymbol(exported);
}

/**
 * A function from a type to the path of the first MemoryId it holds at any depth ('' when it is one), or undefined.
 * It reads type arguments, union and intersection members, properties, call and construct signatures, and index
 * signatures. A class or interface from the TypeScript lib or node_modules is read through its type arguments only.
 * With `producedOnly`, a MemoryId that only a parameter takes does not count, since a value of the type never
 * yields it (a parameter of a parameter does count).
 * @param {ts.Program} program
 * @param {ts.Type} brand
 * @param {{ producedOnly?: boolean }} [options]
 * @returns {(type: ts.Type) => string | undefined}
 */
export function memoryIdFinder(program, brand, { producedOnly = false } = {}) {
  const checker = program.getTypeChecker();
  const answers = new Map();
  const flip = (positive) => (producedOnly ? !positive : positive);

  const foreign = (sf) =>
    program.isSourceFileDefaultLibrary(sf) ||
    program.isSourceFileFromExternalLibrary(sf) ||
    /\/node_modules\//.test(sf.fileName);
  const foreignInterface = (type) => {
    const symbol = type.symbol;
    return (
      symbol !== undefined &&
      Boolean(symbol.flags & (SymbolFlags.Class | SymbolFlags.Interface)) &&
      (symbol.declarations ?? []).length > 0 &&
      symbol.declarations.every((d) => foreign(d.getSourceFile()))
    );
  };

  const first = (items, seen) => {
    for (const [path, type, positive] of items) {
      const hit = walk(type, positive, seen);
      if (hit !== undefined) return `${path}${hit}`;
    }
    return undefined;
  };

  function signatureItems(type, positive) {
    const items = [];
    for (const sig of [...type.getCallSignatures(), ...type.getConstructSignatures()]) {
      for (const param of sig.getParameters()) {
        items.push([`(${param.name})`, checker.getTypeOfSymbol(param), flip(positive)]);
      }
      items.push(['()', checker.getReturnTypeOfSignature(sig), positive]);
      const predicate = checker.getTypePredicateOfSignature(sig);
      if (predicate?.type) items.push(['(is)', predicate.type, positive]);
    }
    return items;
  }

  function objectItems(type, positive) {
    const args = ts.getObjectFlags(type) & ObjectFlags.Reference ? checker.getTypeArguments(type) : [];
    const items = args.map((t, i) => [`<${i}>`, t, positive]);
    if (foreignInterface(type)) return items;
    for (const prop of checker.getPropertiesOfType(type)) {
      items.push([`.${prop.name}`, checker.getTypeOfSymbol(prop), positive]);
    }
    for (const info of checker.getIndexInfosOfType(type)) {
      items.push(['[key]', info.keyType, positive], ['[]', info.type, positive]);
    }
    return [...items, ...signatureItems(type, positive)];
  }

  function walk(type, positive, seen) {
    const done = seen[positive ? 0 : 1];
    if (done.has(type)) return undefined;
    done.add(type);
    const flags = type.flags;
    if (flags & TypeFlags.Intersection && checker.isTypeAssignableTo(type, brand)) return positive ? '' : undefined;
    if (flags & TypeFlags.UnionOrIntersection) {
      return first(
        type.types.map((t) => ['', t, positive]),
        seen,
      );
    }
    if (flags & TypeFlags.TypeParameter) {
      const constraint = type.getConstraint();
      return constraint ? walk(constraint, positive, seen) : undefined;
    }
    return flags & TypeFlags.Object ? first(objectItems(type, positive), seen) : undefined;
  }

  return (type) => {
    if (type === brand) return '';
    if (!answers.has(type)) answers.set(type, walk(type, true, [new Set(), new Set()]));
    return answers.get(type);
  };
}
