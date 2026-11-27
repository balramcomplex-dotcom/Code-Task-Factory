const test = require('node:test');
const assert = require('node:assert/strict');
const { searchProducts } = require(process.env.FORGE_SOLUTION_PATH || '../task-solutions/search.js');
const products = [{ name: 'Green mug', category: 'home', available: true }, { name: 'Red shirt', category: 'fashion', available: true }, { name: 'Blue mug', category: 'home', available: false }];

test('query matches names', () => assert.equal(searchProducts(products, { query: 'mug' }).length, 1));
test('category narrows results', () => assert.equal(searchProducts(products, { query: '', category: 'fashion' })[0].name, 'Red shirt'));
test('unavailable products are excluded', () => assert.equal(searchProducts(products, { query: 'mug' }).some(product => !product.available), false));
