interface CartItem {
  sku: string;
  price: number;
  qty: number;
}

export function cartTotal(items: CartItem[], taxRate: number): number {
  const subtotal = items.reduce((sum, item) => sum + item.price * item.qty, 0);
  return Math.round(subtotal * (1 + taxRate) * 100) / 100;
}

export function mostExpensive(items: CartItem[]): string {
  const sorted = [...items].sort((a, b) => b.price - a.price);
  return sorted[0].sku;
}

export function splitEvenly(total: number, people: number): number[] {
  const share = Math.floor((total / people) * 100) / 100;
  return Array(people).fill(share);
}
