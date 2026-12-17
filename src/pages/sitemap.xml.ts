import catalog from '../../store-products.json';
import blogData from '../../blog-posts.json';

const siteUrl = 'https://aarav.com.np';

export const prerender = true;

export function GET() {
  const paths = [
    '',
    'store.html',
    'return-policy.html',
    'blog.html',
    ...blogData.blogs
      .filter((blog) => blog.isPublished)
      .map((blog) => `blog/${blog.slug}.html`),
    ...catalog.products.map((product) => `products/${product.slug}.html`)
  ];
  const urls = paths
    .map((path) => `<url><loc>${siteUrl}/${path}</loc></url>`)
    .join('');
  const sitemap = `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`;

  return new Response(sitemap, {
    headers: {
      'Content-Type': 'application/xml; charset=utf-8'
    }
  });
}
