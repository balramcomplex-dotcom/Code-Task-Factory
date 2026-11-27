function searchProducts(products, { query = '', category } = {}) { const needle = query.toLowerCase(); return products.filter(product => product.available && product.name.toLowerCase().includes(needle) && (!category || product.category === category)); }
module.exports = { searchProducts };
