import { useCallback, useState } from "react";

export function useCounter(initial = 0, step = 1) {
  const [count, setCount] = useState(initial);
  const increment = useCallback(() => setCount((current) => current + step), [step]);
  const reset = useCallback(() => setCount(initial), [initial]);
  return { count, increment, reset };
}
