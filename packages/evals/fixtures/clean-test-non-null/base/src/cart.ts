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
