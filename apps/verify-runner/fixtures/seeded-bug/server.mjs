// The same shop with a seeded bug: the total counts one item too many.
import { serveShop } from "../shop.mjs";

serveShop({ bug: true });
