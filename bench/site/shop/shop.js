// Tiny storefront: cart lives in localStorage.
const PRODUCTS = {
  'trail-runner-2': { name: 'Trail Runner 2', price: 129, sizes: [40, 41, 42, 43, 44] },
  'road-glide': { name: 'Road Glide', price: 149, sizes: [40, 41, 42, 43, 44] },
  'wool-socks': { name: 'Wool Socks', price: 14 },
  'rain-shell': { name: 'Rain Shell', price: 89, sizes: ['S', 'M', 'L'] },
};
const cart = {
  get: () => JSON.parse(localStorage.getItem('cart') || '[]'),
  set: (c) => { localStorage.setItem('cart', JSON.stringify(c)); renderCount(); },
};
function renderCount() {
  const el = document.getElementById('cart-count');
  if (el) el.textContent = cart.get().reduce((n, l) => n + l.qty, 0);
}
document.addEventListener('DOMContentLoaded', renderCount);
