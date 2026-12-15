import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { access, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';

const projectRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const catalogPath = join(projectRoot, 'store-products.json');
const productsDirectory = join(projectRoot, 'public', 'products');
const dashboardPath = fileURLToPath(new URL('./product-dashboard.html', import.meta.url));
const maxImageBytes = 5 * 1024 * 1024;
const maxRequestBytes = 7 * 1024 * 1024;
const imageTypes = new Map([
  ['image/jpeg', '.jpg'],
  ['image/png', '.png'],
  ['image/webp', '.webp']
]);

const port = Number(process.env.DASHBOARD_PORT || 4179);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('DASHBOARD_PORT must be a valid TCP port.');
}

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

let writeQueue = Promise.resolve();

function sendJson(response, status, value) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  response.end(JSON.stringify(value));
}

function isAllowedHost(request) {
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const allowedOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  return allowedHosts.has(request.headers.host)
    && (!request.headers.origin || allowedOrigins.has(request.headers.origin));
}

async function readCatalog() {
  const parsed = JSON.parse(await readFile(catalogPath, 'utf8'));
  if (!parsed || !Array.isArray(parsed.products)) {
    throw new Error('store-products.json must contain a products array.');
  }
  return parsed;
}

function createSlug(value) {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 70);
}

function uniqueSlug(baseSlug, products) {
  const slugs = new Set(products.map((product) => product.slug));
  let slug = baseSlug;
  let suffix = 2;
  while (slugs.has(slug)) {
    slug = `${baseSlug}-${suffix}`;
    suffix += 1;
  }
  return slug;
}

function decodeImage(dataUrl) {
  if (typeof dataUrl !== 'string') {
    throw new RequestError(400, 'Choose a JPEG, PNG, or WebP product image.');
  }

  const match = dataUrl.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match) {
    throw new RequestError(400, 'Image must be a valid JPEG, PNG, or WebP file.');
  }

  const [, mimeType, encoded] = match;
  const image = Buffer.from(encoded, 'base64');
  if (!image.length || image.length > maxImageBytes) {
    throw new RequestError(413, 'Image must be smaller than 5 MB.');
  }

  const isJpeg = mimeType === 'image/jpeg' && image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff;
  const isPng = mimeType === 'image/png' && image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const isWebp = mimeType === 'image/webp'
    && image.toString('ascii', 0, 4) === 'RIFF'
    && image.toString('ascii', 8, 12) === 'WEBP';

  if (!isJpeg && !isPng && !isWebp) {
    throw new RequestError(400, 'The selected file contents do not match its image type.');
  }

  return { image, extension: imageTypes.get(mimeType) };
}

async function saveProductImage(slug, dataUrl) {
  const { image, extension } = decodeImage(dataUrl);
  await mkdir(productsDirectory, { recursive: true });

  let filename = `${slug}${extension}`;
  let imagePath = join(productsDirectory, filename);
  while (await access(imagePath).then(() => true, () => false)) {
    filename = `${slug}-${randomUUID().slice(0, 8)}${extension}`;
    imagePath = join(productsDirectory, filename);
  }

  await writeFile(imagePath, image, { flag: 'wx' });
  return { url: `/products/${filename}`, path: imagePath };
}

async function removeWrittenImage(imagePath) {
  try {
    await unlink(imagePath);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.error('Unable to remove an unreferenced product image:', error);
    }
  }
}

async function removeUnusedProductImage(imageUrl, products) {
  const match = typeof imageUrl === 'string'
    ? imageUrl.match(/^\/products\/([a-z0-9][a-z0-9._-]*\.(?:jpg|png|webp))$/i)
    : null;
  if (!match || match[1].includes('..') || products.some((product) => product.image === imageUrl)) {
    return undefined;
  }

  try {
    await unlink(join(productsDirectory, match[1]));
    return undefined;
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    console.error('Unable to remove an unused product image:', error);
    return 'The catalog was saved, but its unused local image could not be removed.';
  }
}

function validateProduct(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new RequestError(400, 'Product data is missing or invalid.');
  }

  const name = typeof input.name === 'string' ? input.name.trim() : '';
  const sku = typeof input.sku === 'string' ? input.sku.trim() : '';
  const category = typeof input.category === 'string' ? input.category.trim() : '';
  const description = typeof input.description === 'string' ? input.description.trim() : '';
  const imageAlt = typeof input.imageAlt === 'string' ? input.imageAlt.trim() : '';
  const price = Number(input.price);
  if (!Array.isArray(input.specs) || input.specs.length > 12) {
    throw new RequestError(400, 'Add up to 12 key/value specifications.');
  }
  if (typeof input.inStock !== 'boolean') {
    throw new RequestError(400, 'Choose whether the product is available to order.');
  }
  const specs = input.specs.map((spec) => {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)
      || typeof spec.key !== 'string' || typeof spec.value !== 'string') {
      throw new RequestError(400, 'Each specification must have a key and a value.');
    }
    return { key: spec.key.trim(), value: spec.value.trim() };
  }).filter((spec) => spec.key || spec.value);

  if (!name || name.length > 100) throw new RequestError(400, 'Product name is required and must be 100 characters or fewer.');
  if (!/^[a-zA-Z0-9_-]{2,40}$/.test(sku)) throw new RequestError(400, 'SKU must be 2–40 letters, numbers, hyphens, or underscores.');
  if (!category || category.length > 60) throw new RequestError(400, 'Category is required and must be 60 characters or fewer.');
  if (!Number.isFinite(price) || price < 0 || price > 1_000_000_000 || Math.round(price * 100) !== price * 100) {
    throw new RequestError(400, 'Enter a valid price in NPR (up to two decimal places).');
  }
  if (!description || description.length > 600) throw new RequestError(400, 'Description is required and must be 600 characters or fewer.');
  if (specs.some((spec) => !spec.key || !spec.value)) {
    throw new RequestError(400, 'Enter both a name and a value for each specification.');
  }
  if (specs.some((spec) => spec.key.length > 60 || spec.value.length > 120)) {
    throw new RequestError(400, 'Specification names must be 60 characters or fewer and values 120 characters or fewer.');
  }

  const slug = createSlug(name) || createSlug(sku);
  if (!slug) throw new RequestError(400, 'Product name must contain letters or numbers.');

  return {
    name,
    sku,
    category,
    description,
    imageAlt: imageAlt.slice(0, 160) || name,
    price,
    specs,
    inStock: input.inStock === true,
    slug
  };
}

async function saveCatalogAtomically(catalog) {
  const temporaryPath = `${catalogPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, `${JSON.stringify(catalog, null, 2)}\n`, { flag: 'wx' });
    await rename(temporaryPath, catalogPath);
  } catch (error) {
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }
}

async function addProduct(input) {
  const operation = writeQueue.then(async () => {
    const product = validateProduct(input);
    const catalog = await readCatalog();

    if (catalog.products.some((item) => typeof item.sku === 'string' && item.sku.toLowerCase() === product.sku.toLowerCase())) {
      throw new RequestError(409, 'That SKU is already in the catalog.');
    }

    product.slug = uniqueSlug(product.slug, catalog.products);
    const savedImage = await saveProductImage(product.slug, input.imageDataUrl);
    const nextProduct = {
      sku: product.sku,
      slug: product.slug,
      name: product.name,
      category: product.category,
      price: product.price,
      image: savedImage.url,
      imageAlt: product.imageAlt,
      description: product.description,
      specs: product.specs,
      inStock: product.inStock
    };

    try {
      catalog.products.push(nextProduct);
      await saveCatalogAtomically(catalog);
    } catch (error) {
      await removeWrittenImage(savedImage.path);
      throw error;
    }

    return nextProduct;
  });

  writeQueue = operation.catch(() => {});
  return operation;
}

async function updateProduct(slug, input) {
  const operation = writeQueue.then(async () => {
    const product = validateProduct(input);
    const catalog = await readCatalog();
    const productIndex = catalog.products.findIndex((item) => item.slug === slug);
    if (productIndex === -1) throw new RequestError(404, 'Product not found.');

    if (catalog.products.some((item, index) => index !== productIndex
      && typeof item.sku === 'string'
      && item.sku.toLowerCase() === product.sku.toLowerCase())) {
      throw new RequestError(409, 'That SKU is already in the catalog.');
    }

    const previousProduct = catalog.products[productIndex];
    const otherProducts = catalog.products.filter((_, index) => index !== productIndex);
    product.slug = uniqueSlug(product.slug, otherProducts);
    const savedImage = input.imageDataUrl ? await saveProductImage(product.slug, input.imageDataUrl) : undefined;
    const nextProduct = {
      sku: product.sku,
      slug: product.slug,
      name: product.name,
      category: product.category,
      price: product.price,
      image: savedImage?.url || previousProduct.image,
      imageAlt: product.imageAlt,
      description: product.description,
      specs: product.specs,
      inStock: product.inStock
    };

    catalog.products[productIndex] = nextProduct;
    try {
      await saveCatalogAtomically(catalog);
    } catch (error) {
      if (savedImage) await removeWrittenImage(savedImage.path);
      throw error;
    }

    const warning = savedImage && savedImage.url !== previousProduct.image
      ? await removeUnusedProductImage(previousProduct.image, catalog.products)
      : undefined;
    return { product: nextProduct, warning };
  });

  writeQueue = operation.catch(() => {});
  return operation;
}

async function deleteProduct(slug) {
  const operation = writeQueue.then(async () => {
    const catalog = await readCatalog();
    const productIndex = catalog.products.findIndex((item) => item.slug === slug);
    if (productIndex === -1) throw new RequestError(404, 'Product not found.');

    const [product] = catalog.products.splice(productIndex, 1);
    await saveCatalogAtomically(catalog);
    const warning = await removeUnusedProductImage(product.image, catalog.products);
    return { product, warning };
  });

  writeQueue = operation.catch(() => {});
  return operation;
}

async function readRequestJson(request) {
  const declaredLength = Number(request.headers['content-length'] || 0);
  if (declaredLength > maxRequestBytes) {
    throw new RequestError(413, 'Request is too large. Product images must be smaller than 5 MB.');
  }

  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > maxRequestBytes) {
      throw new RequestError(413, 'Request is too large. Product images must be smaller than 5 MB.');
    }
    chunks.push(chunk);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new RequestError(400, 'Request body must be valid JSON.');
  }
}

function getProductSlug(pathname) {
  const encodedSlug = pathname.slice('/api/products/'.length);
  let slug;
  try {
    slug = decodeURIComponent(encodedSlug);
  } catch {
    throw new RequestError(400, 'Product identifier is invalid.');
  }
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
    throw new RequestError(400, 'Product identifier is invalid.');
  }
  return slug;
}

const server = createServer(async (request, response) => {
  if (!isAllowedHost(request)) {
    sendJson(response, 403, { error: 'Dashboard requests must come from this local dashboard.' });
    return;
  }

  const url = new URL(request.url, `http://127.0.0.1:${port}`);
  try {
    if (request.method === 'GET' && url.pathname === '/') {
      const html = await readFile(dashboardPath);
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'self'; img-src 'self' blob: data: https://images.unsplash.com; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
      });
      response.end(html);
      return;
    }

    if (request.method === 'GET' && url.pathname === '/api/products') {
      const catalog = await readCatalog();
      sendJson(response, 200, catalog);
      return;
    }

    if (request.method === 'GET' && url.pathname.startsWith('/products/')) {
      const filename = url.pathname.slice('/products/'.length);
      if (!/^[a-z0-9][a-z0-9._-]*\.(?:jpg|png|webp)$/i.test(filename) || filename.includes('..')) {
        sendJson(response, 404, { error: 'Product image not found.' });
        return;
      }

      let image;
      try {
        image = await readFile(join(productsDirectory, filename));
      } catch (error) {
        if (error.code === 'ENOENT') {
          throw new RequestError(404, 'Product image not found.');
        }
        throw error;
      }
      const contentType = filename.endsWith('.png') ? 'image/png'
        : filename.endsWith('.webp') ? 'image/webp'
          : 'image/jpeg';
      response.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': 'public, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff'
      });
      response.end(image);
      return;
    }

    if (request.method === 'POST' && url.pathname === '/api/products') {
      if (!request.headers['content-type']?.startsWith('application/json')) {
        throw new RequestError(415, 'Send product data as JSON.');
      }
      const input = await readRequestJson(request);
      const product = await addProduct(input);
      sendJson(response, 201, { product });
      return;
    }

    if (url.pathname.startsWith('/api/products/')) {
      const slug = getProductSlug(url.pathname);
      if (request.method === 'PATCH') {
        if (!request.headers['content-type']?.startsWith('application/json')) {
          throw new RequestError(415, 'Send product data as JSON.');
        }
        const input = await readRequestJson(request);
        const result = await updateProduct(slug, input);
        sendJson(response, 200, result);
        return;
      }

      if (request.method === 'DELETE') {
        const result = await deleteProduct(slug);
        sendJson(response, 200, result);
        return;
      }
    }

    sendJson(response, 404, { error: 'Dashboard endpoint not found.' });
  } catch (error) {
    if (error instanceof RequestError) {
      sendJson(response, error.status, { error: error.message });
      return;
    }

    console.error('Product dashboard request failed:', error);
    sendJson(response, 500, { error: 'Unable to update the catalog. Check the terminal for details.' });
  }
});

server.on('error', (error) => {
  console.error(`Unable to start the product dashboard on port ${port}:`, error.message);
  process.exitCode = 1;
});

server.listen(port, '127.0.0.1', () => {
  console.log(`Product dashboard running at http://127.0.0.1:${port}`);
  console.log('Only this computer can connect to the dashboard.');
});
