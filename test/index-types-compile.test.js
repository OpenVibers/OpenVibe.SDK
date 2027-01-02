'use strict';
// Compile the actual root declaration, with declaration checking enabled. Other imported declaration
// files have their own tests; errors in those files must not hide a duplicate name in this barrel.
const assert = require('node:assert/strict');
const path = require('node:path');
const ts = require('typescript');

const file = path.resolve(__dirname, '../types/index.d.ts');
const program = ts.createProgram([file], {
    strict: true,
    noEmit: true,
    skipLibCheck: false,
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    moduleResolution: ts.ModuleResolutionKind.NodeJs,
});
const root = program.getSourceFile(file);
assert.ok(root, 'the package root declaration is part of the program');
const diagnostics = [...program.getSyntacticDiagnostics(root), ...program.getSemanticDiagnostics(root)]
    .map((d) => {
        const line = d.file && d.start != null ? d.file.getLineAndCharacterOfPosition(d.start).line + 1 : '?';
        return `types/index.d.ts:${line} TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, '\n')}`;
    });
assert.deepEqual(diagnostics, [], 'the root declaration compiles without duplicate or invalid exports');

// Removing both occurrences would silence the compiler, but lose the public namespace. Keep each
// as a full namespace re-export of the original declaration file, not a narrower replacement.
const namespaces = root.statements.filter((s) => ts.isExportDeclaration(s) && s.exportClause && ts.isNamespaceExport(s.exportClause));
for (const name of ['design', 'report']) {
    const matches = namespaces.filter((s) => s.exportClause.name.text === name);
    assert.equal(matches.length, 1, `${name} is exported exactly once`);
    assert.equal(matches[0].moduleSpecifier.text, `./${name}`, `${name} keeps its full declaration namespace`);
}
console.log('  ok  the root declaration compiles and preserves each namespace export');
