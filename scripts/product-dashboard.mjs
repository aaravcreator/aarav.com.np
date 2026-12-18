import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { access, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';

const projectRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const catalogPath = join(projectRoot, 'store-products.json');
const blogPostsPath = join(projectRoot, 'blog-posts.json');
const productsDirectory = join(projectRoot, 'public', 'products');
const productSamplePath = join(projectRoot, 'product-sample.json');
const dashboardPath = fileURLToPath(new URL('./product-dashboard.html', import.meta.url));
const markdownBrowserScriptPath = join(projectRoot, 'node_modules', 'markdown-it', 'dist', 'browser', 'markdown-it.umd.min.js');
const maxImageBytes = 5 * 1024 * 1024;
const maxImagesPerProduct = 8;
const maxRequestBytes = 56 * 1024 * 1024;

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

async function readBlogPosts() {
  const parsed = JSON.parse(await readFile(blogPostsPath, 'utf8'));
  if (!parsed || !Array.isArray(parsed.blogs)) {
    throw new Error('blog-posts.json must contain a blogs array.');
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

  const match = dataUrl.match(/^data:[^,]*;base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match) {
    throw new RequestError(400, 'Image must be a valid JPEG, PNG, or WebP file.');
  }

  const [, encoded] = match;
  const image = Buffer.from(encoded, 'base64');
  if (!image.length || image.length > maxImageBytes) {
    throw new RequestError(413, 'Image must be smaller than 5 MB.');
  }

  const isJpeg = image.length >= 3 && image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff;
  const isPng = image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const isWebp = image.length >= 12
    && image.toString('ascii', 0, 4) === 'RIFF'
    && image.toString('ascii', 8, 12) === 'WEBP';
  const extension = isJpeg ? '.jpg' : isPng ? '.png' : isWebp ? '.webp' : null;

  if (!extension) {
    throw new RequestError(400, 'Image contents are not JPEG, PNG, or WebP. Convert HEIC/HEIF/AVIF images to one of these formats and retry.');
  }

  return { image, extension };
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

async function saveProductImages(slug, dataUrls) {
  if (!Array.isArray(dataUrls) || dataUrls.length < 1 || dataUrls.length > maxImagesPerProduct) {
    throw new RequestError(400, `Choose between 1 and ${maxImagesPerProduct} product images.`);
  }

  const savedImages = [];
  try {
    for (const [index, dataUrl] of dataUrls.entries()) {
      const imageSlug = index === 0 ? slug : `${slug}-${index + 1}`;
      savedImages.push(await saveProductImage(imageSlug, dataUrl));
    }
  } catch (error) {
    await Promise.all(savedImages.map((savedImage) => removeWrittenImage(savedImage.path)));
    throw error;
  }

  return savedImages;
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

function productImages(product) {
  return Array.isArray(product.images) && product.images.length
    ? product.images
    : product.image ? [product.image] : [];
}

async function removeUnusedProductImage(imageUrl, products) {
  const match = typeof imageUrl === 'string'
    ? imageUrl.match(/^\/products\/([a-z0-9][a-z0-9._-]*\.(?:jpg|png|webp))$/i)
    : null;
  if (!match
    || match[1].includes('..')
    || /^default_electronics_placeholder\./i.test(match[1])
    || products.some((product) => (
      product.image === imageUrl || productImages(product).includes(imageUrl)
    ))) {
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

function imageDataUrlsFromInput(input) {
  if (input.imageDataUrls === undefined) {
    return input.imageDataUrl ? [input.imageDataUrl] : [];
  }
  if (!Array.isArray(input.imageDataUrls)) {
    throw new RequestError(400, 'Product images must be provided as a list.');
  }
  return input.imageDataUrls;
}

function productImageUrlsFromInput(input) {
  if (input.images !== undefined && !Array.isArray(input.images)) {
    throw new RequestError(400, 'Product image URLs must be provided as a list.');
  }
  const imageUrls = Array.isArray(input.images) && input.images.length
    ? input.images
    : input.image ? [input.image] : [];
  if (imageUrls.length > maxImagesPerProduct) {
    throw new RequestError(400, `A product can have up to ${maxImagesPerProduct} images.`);
  }

  const normalizedUrls = imageUrls.map((imageUrl) => {
    if (typeof imageUrl !== 'string' || !imageUrl.trim() || imageUrl.length > 2048) {
      throw new RequestError(400, 'Each product image must have a valid URL.');
    }
    const value = imageUrl.trim();
    if (/^\/products\/[a-z0-9][a-z0-9._-]*\.(?:jpg|png|webp)$/i.test(value) && !value.includes('..')) {
      return value;
    }

    let url;
    try {
      url = new URL(value);
    } catch {
      throw new RequestError(400, 'Use an HTTPS image URL or an existing /products/ image path.');
    }
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) {
      throw new RequestError(400, 'Use an HTTPS image URL or an existing /products/ image path.');
    }
    return value;
  });
  if (new Set(normalizedUrls).size !== normalizedUrls.length) {
    throw new RequestError(400, 'Product image URLs must be unique.');
  }
  return normalizedUrls;
}

async function validateLocalProductImages(imageUrls) {
  for (const imageUrl of imageUrls.filter((value) => value.startsWith('/products/'))) {
    try {
      await access(join(productsDirectory, imageUrl.slice('/products/'.length)));
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw new RequestError(400, 'A local product image was not found. Upload it first or use an HTTPS image URL.');
      }
      throw error;
    }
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
  if ((input.seoTitle !== undefined && typeof input.seoTitle !== 'string')
    || (input.seoDescription !== undefined && typeof input.seoDescription !== 'string')) {
    throw new RequestError(400, 'SEO title and description must be text.');
  }
  const seoTitle = typeof input.seoTitle === 'string' ? input.seoTitle.trim() : '';
  const seoDescription = typeof input.seoDescription === 'string' ? input.seoDescription.trim() : '';
  if (input.seoKeywords !== undefined && !Array.isArray(input.seoKeywords)) {
    throw new RequestError(400, 'SEO keywords must be provided as a list.');
  }
  const seoKeywords = (input.seoKeywords || []).map((keyword) => {
    if (typeof keyword !== 'string') {
      throw new RequestError(400, 'Each SEO keyword must be text.');
    }
    return keyword.trim();
  }).filter(Boolean);
  const imageAlt = typeof input.imageAlt === 'string' ? input.imageAlt.trim() : '';
  const price = Number(input.price);
  if (!Array.isArray(input.specs) || input.specs.length > 30) {
    throw new RequestError(400, 'Add up to 30 key/value specifications.');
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
  if (!description || description.length > 1000) throw new RequestError(400, 'Description is required and must be 1000 characters or fewer.');
  if (seoTitle.length > 100) throw new RequestError(400, 'SEO title must be 100 characters or fewer.');
  if (seoDescription.length > 300) throw new RequestError(400, 'SEO description must be 300 characters or fewer.');
  if (seoKeywords.length > 20) throw new RequestError(400, 'Add up to 20 SEO keywords.');
  if (seoKeywords.some((keyword) => keyword.length > 80)) {
    throw new RequestError(400, 'Each SEO keyword must be 80 characters or fewer.');
  }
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
    seoTitle,
    seoDescription,
    seoKeywords,
    imageAlt: imageAlt.slice(0, 160) || name,
    price,
    specs,
    inStock: input.inStock === true,
    slug
  };
}

function validateBlogPost(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new RequestError(400, 'Blog post data is missing or invalid.');
  }
  if ((input.author !== undefined && typeof input.author !== 'string')
    || (input.coverImage !== undefined && typeof input.coverImage !== 'string')
    || (input.imageAlt !== undefined && typeof input.imageAlt !== 'string')
    || (input.seoTitle !== undefined && typeof input.seoTitle !== 'string')
    || (input.seoDescription !== undefined && typeof input.seoDescription !== 'string')
    || (input.isPublished !== undefined && typeof input.isPublished !== 'boolean')) {
    throw new RequestError(400, 'Optional blog fields must use their expected text and publication types.');
  }

  const title = typeof input.title === 'string' ? input.title.trim() : '';
  const excerpt = typeof input.excerpt === 'string' ? input.excerpt.trim() : '';
  const content = typeof input.content === 'string' ? input.content.trim() : '';
  const author = typeof input.author === 'string' ? input.author.trim() : '';
  const publishedAt = typeof input.publishedAt === 'string' ? input.publishedAt.trim() : '';
  const coverImage = typeof input.coverImage === 'string' ? input.coverImage.trim() : '';
  const imageAlt = typeof input.imageAlt === 'string' ? input.imageAlt.trim() : '';
  const seoTitle = typeof input.seoTitle === 'string' ? input.seoTitle.trim() : '';
  const seoDescription = typeof input.seoDescription === 'string' ? input.seoDescription.trim() : '';
  const tags = Array.isArray(input.tags)
    ? input.tags.map((tag) => typeof tag === 'string' ? tag.trim() : '')
    : [];

  if ((input.tags !== undefined && !Array.isArray(input.tags))
    || tags.some((tag) => !tag)
    || tags.length > 12
    || tags.some((tag) => tag.length > 40)) {
    throw new RequestError(400, 'Add up to 12 non-empty blog tags, each 40 characters or fewer.');
  }
  if (!title || title.length > 120) throw new RequestError(400, 'Blog title is required and must be 120 characters or fewer.');
  if (!excerpt || excerpt.length > 400) throw new RequestError(400, 'Blog summary is required and must be 400 characters or fewer.');
  if (!content || content.length > 30000) throw new RequestError(400, 'Blog content is required and must be 30,000 characters or fewer.');
  if (author.length > 80) throw new RequestError(400, 'Author name must be 80 characters or fewer.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(publishedAt)
    || Number.isNaN(Date.parse(`${publishedAt}T00:00:00Z`))
    || new Date(`${publishedAt}T00:00:00Z`).toISOString().slice(0, 10) !== publishedAt) {
    throw new RequestError(400, 'Choose a valid publication date.');
  }
  if (coverImage.length > 2048) throw new RequestError(400, 'Cover image URL must be 2,048 characters or fewer.');
  if (coverImage) {
    let url;
    try {
      url = new URL(coverImage);
    } catch {
      throw new RequestError(400, 'Cover image must be an HTTPS URL.');
    }
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) {
      throw new RequestError(400, 'Cover image must be an HTTPS URL.');
    }
  }
  if (seoTitle.length > 100) throw new RequestError(400, 'SEO title must be 100 characters or fewer.');
  if (seoDescription.length > 300) throw new RequestError(400, 'SEO description must be 300 characters or fewer.');

  const slug = createSlug(title);
  if (!slug) throw new RequestError(400, 'Blog title must contain letters or numbers.');

  return {
    title,
    slug,
    excerpt,
    content,
    author: author || 'Aarav Components',
    publishedAt,
    coverImage,
    imageAlt: imageAlt.slice(0, 160) || title,
    tags,
    seoTitle,
    seoDescription,
    isPublished: input.isPublished === true
  };
}

async function saveJsonAtomically(filePath, value) {
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
    await rename(temporaryPath, filePath);
  } catch (error) {
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }
}

async function saveCatalogAtomically(catalog) {
  await saveJsonAtomically(catalogPath, catalog);
}

async function addProduct(input) {
  const operation = writeQueue.then(async () => {
    const product = validateProduct(input);
    const catalog = await readCatalog();

    if (catalog.products.some((item) => typeof item.sku === 'string' && item.sku.toLowerCase() === product.sku.toLowerCase())) {
      throw new RequestError(409, 'That SKU is already in the catalog.');
    }

    product.slug = uniqueSlug(product.slug, catalog.products);
    const imageUrls = productImageUrlsFromInput(input);
    const imageDataUrls = imageDataUrlsFromInput(input);
    await validateLocalProductImages(imageUrls);
    if (imageUrls.length && imageDataUrls.length) {
      throw new RequestError(400, 'Provide image URLs or upload image files, not both.');
    }
    if (!imageUrls.length && !imageDataUrls.length) {
      throw new RequestError(400, 'Add at least one product image URL or upload an image.');
    }
    const savedImages = imageUrls.length ? [] : await saveProductImages(product.slug, imageDataUrls);
    const images = imageUrls.length ? imageUrls : savedImages.map((savedImage) => savedImage.url);
    const nextProduct = {
      sku: product.sku,
      slug: product.slug,
      name: product.name,
      category: product.category,
      price: product.price,
      image: images[0],
      images,
      imageAlt: product.imageAlt,
      description: product.description,
      seoTitle: product.seoTitle,
      seoDescription: product.seoDescription,
      seoKeywords: product.seoKeywords,
      specs: product.specs,
      inStock: product.inStock
    };

    try {
      catalog.products.push(nextProduct);
      await saveCatalogAtomically(catalog);
    } catch (error) {
      await Promise.all(savedImages.map((savedImage) => removeWrittenImage(savedImage.path)));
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
    const previousImages = productImages(previousProduct);
    const retainedImages = input.retainedImages === undefined ? previousImages : input.retainedImages;
    if (!Array.isArray(retainedImages)
      || retainedImages.length > maxImagesPerProduct
      || retainedImages.some((image) => typeof image !== 'string' || !previousImages.includes(image))
      || new Set(retainedImages).size !== retainedImages.length) {
      throw new RequestError(400, 'Keep only images that already belong to this product.');
    }
    const newImageDataUrls = imageDataUrlsFromInput(input);
    if (retainedImages.length + newImageDataUrls.length > maxImagesPerProduct) {
      throw new RequestError(400, `A product can have up to ${maxImagesPerProduct} images.`);
    }
    if (retainedImages.length + newImageDataUrls.length === 0) {
      throw new RequestError(400, 'Keep at least one product image.');
    }

    const savedImages = newImageDataUrls.length
      ? await saveProductImages(product.slug, newImageDataUrls)
      : [];
    const images = [...retainedImages, ...savedImages.map((savedImage) => savedImage.url)];
    const nextProduct = {
      sku: product.sku,
      slug: product.slug,
      name: product.name,
      category: product.category,
      price: product.price,
      image: images[0],
      images,
      imageAlt: product.imageAlt,
      description: product.description,
      seoTitle: product.seoTitle,
      seoDescription: product.seoDescription,
      seoKeywords: product.seoKeywords,
      specs: product.specs,
      inStock: product.inStock
    };

    catalog.products[productIndex] = nextProduct;
    try {
      await saveCatalogAtomically(catalog);
    } catch (error) {
      await Promise.all(savedImages.map((savedImage) => removeWrittenImage(savedImage.path)));
      throw error;
    }

    let cleanupFailed = false;
    for (const image of previousImages.filter((url) => !images.includes(url))) {
      if (await removeUnusedProductImage(image, catalog.products)) cleanupFailed = true;
    }
    const warning = cleanupFailed
      ? 'The catalog was saved, but one or more unused local images could not be removed.'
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
    let cleanupFailed = false;
    for (const image of productImages(product)) {
      if (await removeUnusedProductImage(image, catalog.products)) cleanupFailed = true;
    }
    const warning = cleanupFailed
      ? 'The product was deleted, but one or more unused local images could not be removed.'
      : undefined;
    return { product, warning };
  });

  writeQueue = operation.catch(() => {});
  return operation;
}

async function addBlogPost(input) {
  const operation = writeQueue.then(async () => {
    const blog = validateBlogPost(input);
    const data = await readBlogPosts();
    blog.slug = uniqueSlug(blog.slug, data.blogs);
    blog.createdAt = new Date().toISOString();
    blog.updatedAt = blog.createdAt;
    data.blogs.push(blog);
    await saveJsonAtomically(blogPostsPath, data);
    return blog;
  });

  writeQueue = operation.catch(() => {});
  return operation;
}

async function updateBlogPost(slug, input) {
  const operation = writeQueue.then(async () => {
    const validatedBlog = validateBlogPost(input);
    const data = await readBlogPosts();
    const blogIndex = data.blogs.findIndex((blog) => blog.slug === slug);
    if (blogIndex === -1) throw new RequestError(404, 'Blog post not found.');

    const previousBlog = data.blogs[blogIndex];
    const nextBlog = {
      ...validatedBlog,
      slug: previousBlog.slug,
      createdAt: previousBlog.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    data.blogs[blogIndex] = nextBlog;
    await saveJsonAtomically(blogPostsPath, data);
    return nextBlog;
  });

  writeQueue = operation.catch(() => {});
  return operation;
}

async function deleteBlogPost(slug) {
  const operation = writeQueue.then(async () => {
    const data = await readBlogPosts();
    const blogIndex = data.blogs.findIndex((blog) => blog.slug === slug);
    if (blogIndex === -1) throw new RequestError(404, 'Blog post not found.');
    const [blog] = data.blogs.splice(blogIndex, 1);
    await saveJsonAtomically(blogPostsPath, data);
    return blog;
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

function getBlogSlug(pathname) {
  const encodedSlug = pathname.slice('/api/blogs/'.length);
  let slug;
  try {
    slug = decodeURIComponent(encodedSlug);
  } catch {
    throw new RequestError(400, 'Blog identifier is invalid.');
  }
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
    throw new RequestError(400, 'Blog identifier is invalid.');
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

    if (request.method === 'GET' && url.pathname === '/dashboard-assets/markdown-it.umd.min.js') {
      const script = await readFile(markdownBrowserScriptPath);
      response.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      response.end(script);
      return;
    }

    if (request.method === 'GET' && url.pathname === '/product-sample.json') {
      const sample = await readFile(productSamplePath);
      response.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': 'attachment; filename="sample-product.json"',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      response.end(sample);
      return;
    }

    if (request.method === 'GET' && url.pathname === '/api/products') {
      const catalog = await readCatalog();
      sendJson(response, 200, catalog);
      return;
    }

    if (request.method === 'GET' && url.pathname === '/api/blogs') {
      const blogs = await readBlogPosts();
      sendJson(response, 200, blogs);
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

    if (request.method === 'POST' && url.pathname === '/api/blogs') {
      if (!request.headers['content-type']?.startsWith('application/json')) {
        throw new RequestError(415, 'Send blog post data as JSON.');
      }
      const input = await readRequestJson(request);
      const blog = await addBlogPost(input);
      sendJson(response, 201, { blog });
      return;
    }

    if (url.pathname.startsWith('/api/blogs/')) {
      const slug = getBlogSlug(url.pathname);
      if (request.method === 'PATCH') {
        if (!request.headers['content-type']?.startsWith('application/json')) {
          throw new RequestError(415, 'Send blog post data as JSON.');
        }
        const input = await readRequestJson(request);
        const blog = await updateBlogPost(slug, input);
        sendJson(response, 200, { blog });
        return;
      }

      if (request.method === 'DELETE') {
        const blog = await deleteBlogPost(slug);
        sendJson(response, 200, { blog });
        return;
      }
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
