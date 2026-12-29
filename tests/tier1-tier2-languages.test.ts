import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { extractSfcFile } from '../src/extractors/sfc-extractor.js';
import { extractLiquidFile } from '../src/extractors/liquid-extractor.js';
import { extractSwiftFile } from '../src/extractors/swift-extractor.js';
import { extractDartFile } from '../src/extractors/dart-extractor.js';
import { extractRubyFile } from '../src/extractors/ruby-extractor.js';
import { extractLuaFile } from '../src/extractors/lua-extractor.js';
import { extractSolidityFile } from '../src/extractors/solidity-extractor.js';

const FIXTURES = fs.existsSync(path.resolve(import.meta.dirname, 'fixtures/tier1-tier2'))
  ? path.resolve(import.meta.dirname, 'fixtures/tier1-tier2')
  : path.resolve(process.cwd(), 'tests/fixtures/tier1-tier2');
const read = (name: string) => fs.readFileSync(path.join(FIXTURES, name), 'utf8');

describe('Tier 1 + Tier 2 Language Extractors', () => {
  it('Vue SFC preserves exact 1-based line offsets and template renders', () => {
    const res = extractSfcFile('UserCard.vue', read('UserCard.vue'));
    const fn = res.symbols.find((s) => s.name === 'formatName');
    assert.ok(fn, 'expected formatName symbol');
    assert.equal(fn.startLine, 17, 'must match actual 1-based line in UserCard.vue');
    assert.ok(res.edges.some((e) => e.kind === 'renders' && e.target === 'AvatarBadge'));
    assert.ok(res.edges.some((e) => e.kind === 'imports' && e.target === './AvatarBadge.vue'));
  });

  it('Svelte SFC extracts script functions and rendered components', () => {
    const res = extractSfcFile('Counter.svelte', read('Counter.svelte'));
    assert.ok(res.symbols.some((s) => s.name === 'increment' && s.startLine === 5));
    assert.ok(res.edges.some((e) => e.kind === 'renders' && e.target === 'StepButton'));
  });

  it('Astro SFC extracts frontmatter TS and preserves line numbers', () => {
    const res = extractSfcFile('index.astro', read('index.astro'));
    assert.ok(res.symbols.some((s) => s.name === 'buildTitle' && s.startLine === 5));
    assert.ok(res.edges.some((e) => e.kind === 'renders' && e.target === 'HeroBanner'));
  });

  it('Swift extracts protocols, classes, methods, conformances, imports', () => {
    const res = extractSwiftFile('AuthService.swift', read('AuthService.swift'));
    assert.ok(res.symbols.some((s) => s.name === 'TokenStore' && s.kind === 'interface'));
    assert.ok(res.symbols.some((s) => s.name === 'AuthService' && s.kind === 'class'));
    assert.ok(res.symbols.some((s) => s.name === 'login' && s.kind === 'method'));
    assert.ok(res.edges.some((e) => e.kind === 'implements' && e.target === 'ObservableObject'));
  });

  it('Dart/Flutter extracts widgets, superclass, imports, and async functions', () => {
    const res = extractDartFile('profile_screen.dart', read('profile_screen.dart'));
    assert.ok(res.symbols.some((s) => s.name === 'ProfileScreen' && s.kind === 'class'));
    assert.ok(res.symbols.some((s) => s.name === 'fetchDisplayName' && s.kind === 'function'));
    assert.ok(res.edges.some((e) => e.kind === 'extends' && e.target === 'StatelessWidget'));
    assert.ok(res.edges.some((e) => e.kind === 'imports' && e.target === '../services/auth_service.dart'));
  });

  it('Ruby extracts modules, classes, inheritance, mixins, requires, and methods', () => {
    const res = extractRubyFile('billing_service.rb', read('billing_service.rb'));
    assert.ok(res.symbols.some((s) => s.name === 'Billing' && s.kind === 'module'));
    assert.ok(res.symbols.some((s) => s.name === 'InvoiceService' && s.kind === 'class'));
    assert.ok(res.symbols.some((s) => s.name === 'charge' && s.kind === 'method'));
    assert.ok(res.edges.some((e) => e.kind === 'extends' && e.target === 'BaseService'));
    assert.ok(res.edges.some((e) => e.kind === 'implements' && e.target === 'Auditable'));
  });

  it('Luau extracts exported types, module methods, and requires', () => {
    const res = extractLuaFile('inventory.luau', read('inventory.luau'));
    assert.equal(res.language, 'luau');
    assert.ok(res.symbols.some((s) => s.name === 'InventorySlot' && s.kind === 'type' && s.exported));
    assert.ok(res.symbols.some((s) => s.name === 'addItem' && s.kind === 'method'));
    assert.ok(res.edges.some((e) => e.kind === 'imports' && e.target === 'ReplicatedStorage/Items'));
  });

  it('Solidity extracts contracts, inheritance, events, modifiers, and functions', () => {
    const res = extractSolidityFile('Vault.sol', read('Vault.sol'));
    assert.ok(res.symbols.some((s) => s.name === 'Vault' && s.kind === 'contract'));
    assert.ok(res.symbols.some((s) => s.name === 'Deposited' && s.kind === 'event'));
    assert.ok(res.symbols.some((s) => s.name === 'nonZero' && s.kind === 'modifier'));
    assert.ok(res.symbols.some((s) => s.name === 'deposit' && s.kind === 'method'));
    assert.ok(res.edges.some((e) => e.kind === 'extends' && e.target === 'Ownable'));
  });

  it('Liquid extracts render/section/layout edges, assign/capture vars, and schema', () => {
    const res = extractLiquidFile('product-card.liquid', read('product-card.liquid'));
    assert.ok(res.edges.some((e) => e.kind === 'renders' && e.target === 'snippets/price-badge.liquid'));
    assert.ok(res.edges.some((e) => e.kind === 'imports' && e.target === 'sections/related-products.liquid'));
    assert.ok(res.edges.some((e) => e.kind === 'imports' && e.target === 'layout/theme.liquid'));
    assert.ok(res.symbols.some((s) => s.name === 'badge_text' && s.kind === 'variable'));
    assert.ok(res.symbols.some((s) => s.name === 'schema' && s.kind === 'type'));
  });
});
