import { vi } from "vitest";

/** What `make` makes, whose session has only `value` as its random values. */
export function withSession<T>(value: number, make: () => T) {
  const random = vi
    .spyOn(crypto, "getRandomValues")
    .mockImplementation((array) => {
      if (array instanceof Uint32Array) array.fill(value);
      return array;
    });
  try {
    return make();
  } finally {
    random.mockRestore();
  }
}
