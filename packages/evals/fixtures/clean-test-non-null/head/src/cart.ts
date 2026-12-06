export interface CartItem {
  sku: string;
  quantity: number;
}

export interface Cart {
  items: readonly CartItem[];
}

export function emptyCart(): Cart {
  return { items: [] };
}

/** The cart with `quantity` more of `sku`, merged into its line when the cart already has one. */
export function addItem(cart: Cart, sku: string, quantity: number): Cart {
  if (!Number.isInteger(quantity) || quantity < 1) {
    throw new RangeError(`quantity must be a whole number of at least 1, not ${quantity}`);
  }
  const existing = cart.items.find((item) => item.sku === sku);
  if (existing === undefined) return { items: [...cart.items, { sku, quantity }] };
  return {
    items: cart.items.map((item) =>
      item.sku === sku ? { sku, quantity: item.quantity + quantity } : item,
    ),
  };
}
