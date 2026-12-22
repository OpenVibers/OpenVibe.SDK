#!/usr/bin/env node
'use strict';
/**
 * Re-copies the contract types in types/contracts.d.ts from the installed openvibe-contracts, so they are what that
 * release says (test/types.test.js checks it). The copy holds the contracts it already names; new ones are added by hand.
 * The pin bot runs it with every openvibe-contracts bump (package.json "pinBump"): on 2026-12-22 main was red for hours
 * because a release changed one type and the pin moved without it.
 */
const fs = require('fs');
const path = require('path');

const START = /\n(?=\/\*\* [a-z]+\.[a-z-]+@)/;
const idOf = (block) => block.match(/^\/\*\* ([a-z]+\.[a-z-]+)@/)[1];

/** `ours` with each contract block replaced by the one of the same id in `theirs` → { text, changed: [id] } */
function recopy(ours, theirs) {
    const source = new Map(theirs.split(START).slice(1).map((b) => [idOf(b), b.trim()]));
    const [head, ...blocks] = ours.split(START);
    const changed = [];
    const out = blocks.map((b) => {
        if (theirs.includes(b.trim())) return b;
        const id = idOf(b);
        if (!source.has(id)) throw new Error(`${id} is not in openvibe-contracts`);
        changed.push(id);
        return b.replace(b.trim(), () => source.get(id));
    });
    return { text: [head, ...out].join('\n'), changed };
}

if (require.main === module) {
    const root = path.join(__dirname, '..');
    const file = path.join(root, 'types/contracts.d.ts');
    const theirs = fs.readFileSync(path.join(root, 'node_modules/openvibe-contracts/generated/typescript/index.d.ts'), 'utf8');
    const { text, changed } = recopy(fs.readFileSync(file, 'utf8'), theirs);
    if (changed.length) fs.writeFileSync(file, text);
    console.log(changed.length ? `re-copied ${changed.join(', ')}` : 'types/contracts.d.ts is current');
}

module.exports = { recopy };
