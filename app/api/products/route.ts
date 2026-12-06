import { NextRequest, NextResponse } from 'next/server';
import { revalidatePath } from 'next/cache';
import { createSupabaseServerClient, requireAdmin, isAdmin } from '@/lib/supabase/server';
import { normalizeCategoryIds } from '@/lib/productCategories';

/** Storefront pages are statically cached (ISR + CDN), so an admin edit is not
 *  visible on the live site until the cache is dropped. */
function revalidateStorefront() {
    revalidatePath('/');
    revalidatePath('/shop');
    revalidatePath('/product/[slug]', 'page');
}

// GET /api/products - List all products (public)
export async function GET(request: NextRequest) {
    try {
        let supabase = await createSupabaseServerClient();
        const { searchParams } = new URL(request.url);
        let admin = false;

        // Check admin status - gracefully handle if service role key is missing
        try {
            admin = await isAdmin();
            // Only use admin client if service role key is available
            if (admin && process.env.SUPABASE_SERVICE_ROLE_KEY) {
                console.log("Admin requesting products: Switching to Service Role Client");
                const { createSupabaseAdmin } = await import('@/lib/supabase/server');
                supabase = createSupabaseAdmin();
            }
        } catch {
            // If admin check fails, continue as non-admin
            admin = false;
        }

        // Query parameters
        const category = searchParams.get('category');
        const search = searchParams.get('search');
        const limitParam = searchParams.get('limit');
        let limit: number | null = null;
        if (limitParam && limitParam !== 'all' && limitParam !== 'unlimited' && limitParam !== '0') {
            const parsed = parseInt(limitParam);
            if (!isNaN(parsed) && parsed > 0) {
                limit = parsed;
            }
        }
        // Safety cap: prevent unbounded queries from anonymous callers while
        // still returning the full catalog (up to 1000 active products).
        if (!admin && limit === null) {
            limit = 1000;
        }

        const offset = parseInt(searchParams.get('offset') || '0');
        const sortBy = searchParams.get('sort') || 'display_order';
        const order = searchParams.get('order') === 'desc' ? false : true;
        // `view=summary` returns just the columns a list screen renders.
        // The full shape below joins eight related tables and selects every
        // product column; pulling that for a 100-row admin table meant
        // megabytes of combo pricing, size rows and add-ons that the table
        // never displays, which is the bulk of the wait on /admin/products.
        const summary = searchParams.get('view') === 'summary';
        // Only count when the caller actually paginates. count:'exact' makes
        // Postgres walk the whole matching set on every request.
        const wantCount = searchParams.get('count') !== 'false' && !summary;

        const SUMMARY_FIELDS = `
                id, name, slug, price, discount_price, stock_remaining,
                low_stock_threshold, is_active, created_at,
                category_id, category_ids,
                category:categories(id, name),
                images:product_images(image_url, display_order)
            `;

        const FULL_FIELDS = `
                *,
                category:categories(id, name, slug),
                images:product_images(id, image_url, display_order, color),
                sizes:product_sizes(id, size, stock_count),
                mom_baby_combos(id, mom_price, baby_base_price),
                family_combos(id, mother_price, father_price, baby_base_price),
                couple_combos(id, women_price, men_price),
                addons:product_addons(id, name, price),
                baby_size_prices(id, size, price)
            `;

        let query = supabase
            .from('products')
            .select(
                summary ? SUMMARY_FIELDS : FULL_FIELDS,
                wantCount ? { count: 'exact' } : undefined
            );

        // For non-admins, force active only
        if (!admin) {
            query = query.eq('is_active', true);
        }

        // Filter by category (supports both category UUID and slug)
        if (category) {
            const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(category);
            let catId: string | null = isUUID ? category : null;

            if (!catId) {
                const { data: cat } = await supabase
                    .from('categories')
                    .select('id')
                    .eq('slug', category)
                    .single();
                catId = cat?.id ?? null;
            }

            if (catId) {
                // A product can sit in several categories; category_id is only
                // its primary one, so match against the whole list as well.
                query = query.or(`category_id.eq.${catId},category_ids.cs.{${catId}}`);
            }
        }

        // Search by name
        if (search) {
            query = query.ilike('name', `%${search}%`);
        }

        query = query.order(sortBy, { ascending: order });

        if (limit !== null) {
            query = query.range(offset, offset + limit - 1);
        } else if (offset > 0) {
            query = query.range(offset, offset + 10000);
        }

        const { data: products, error, count } = await query;

        if (error) {
            console.error('Products fetch error:', error);
            return NextResponse.json({ error: error.message }, { status: 500 });
        }

        console.log(`Fetch success: ${products?.length} products found. (Admin: ${admin})`);

        // Cache public product listings at CDN for 5 min. Admin requests bypass cache.
        const cacheHeaders = !admin
            ? { 'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=60' }
            : { 'Cache-Control': 'no-store' };

        return NextResponse.json({
            products: products || [],
            pagination: { limit, offset, total: count || 0 }
        }, { headers: cacheHeaders });
    } catch (error) {
        console.error('Products API error:', error);
        return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
    }
}

// POST /api/products - Create product (admin only)
export async function POST(request: NextRequest) {
    try {
        await requireAdmin();
        console.log("Starting Product Creation...");

        // Parse Body
        const body = await request.json();
        const {
            slug,
            name,
            description,
            category_id,
            category_ids,
            price,
            discount_price,
            discount_type,
            discount_value,
            stock_total = 0,
            stock_remaining = 0,
            low_stock_threshold = 5,
            is_active = true,
            is_new = false,
            is_best_seller = false,
            sizes = [],
            colors = [],
            is_mom_baby = false,
            is_family_combo = false,
            is_couple_combo = false,
            allow_baby_only = false,
            addons = [],
            mom_baby_combos = [],
            family_combos = [],
            couple_combos = [],
            baby_size_prices = []
        } = body;

        // Validation
        if (!slug || !name || !price) {
            console.error("Missing required fields:", { slug, name, price });
            return NextResponse.json(
                { error: 'Missing required fields: slug, name, price' },
                { status: 400 }
            );
        }

        // The first category picked is the product's primary one.
        const categoryIds = normalizeCategoryIds(category_ids, category_id);

        // Use Service Role Client for INSERT to bypass RLS
        const { createSupabaseAdmin } = await import('@/lib/supabase/server');
        const supabaseAdmin = createSupabaseAdmin();

        console.log("Inserting product into DB...", { slug, name, is_active });

        const { data: product, error: productError } = await supabaseAdmin
            .from('products')
            .insert({
                slug,
                name,
                description,
                category_id: categoryIds[0] ?? null,
                category_ids: categoryIds,
                price,
                discount_price,
                discount_type,
                discount_value,
                stock_total,
                stock_remaining,
                low_stock_threshold,
                is_active,
                is_new,
                is_best_seller,
                colors,
                is_mom_baby,
                is_family_combo,
                is_couple_combo,
                allow_baby_only
            })
            .select()
            .single();

        if (productError) {
            console.error('Product creation error (Supabase):', productError);
            return NextResponse.json({ error: `Database Error: ${productError.message}` }, { status: 500 });
        }

        console.log("Product inserted successfully:", product.id);

        // Create sizes if provided
        if (sizes.length > 0) {
            const sizeRecords = sizes.map((s: { size: string; stock_count: number }) => ({
                product_id: product.id,
                size: s.size,
                stock_count: s.stock_count || 0
            }));

            const { error: sizesError } = await supabaseAdmin
                .from('product_sizes')
                .insert(sizeRecords);

            if (sizesError) {
                console.error('Sizes creation error:', sizesError);
                // We don't fail the whole request but we log it
            }
        }

        if (mom_baby_combos.length > 0) {
            await supabaseAdmin.from('mom_baby_combos').insert(
                mom_baby_combos.map((c: any) => ({ product_id: product.id, mom_price: c.mom_price, baby_base_price: c.baby_base_price }))
            );
        }

        if (family_combos.length > 0) {
            await supabaseAdmin.from('family_combos').insert(
                family_combos.map((c: any) => ({ product_id: product.id, mother_price: c.mother_price, father_price: c.father_price, baby_base_price: c.baby_base_price }))
            );
        }

        if (couple_combos.length > 0) {
            await supabaseAdmin.from('couple_combos').insert(
                couple_combos.map((c: any) => ({ product_id: product.id, women_price: c.women_price, men_price: c.men_price }))
            );
        }

        const validAddons = addons.filter((a: any) => a.name && a.price);
        if (validAddons.length > 0) {
            await supabaseAdmin.from('product_addons').insert(
                validAddons.map((a: any) => ({ product_id: product.id, name: a.name, price: a.price }))
            );
        }

        if (baby_size_prices.length > 0) {
            await supabaseAdmin.from('baby_size_prices').insert(
                baby_size_prices.map((p: any) => ({ product_id: product.id, size: p.size, price: p.price }))
            );
        }

        // Fetch complete product with relations for immediate return
        const { data: fullProduct, error: fetchError } = await supabaseAdmin
            .from('products')
            .select(`
                *,
                category:categories(*),
                images:product_images(*),
                sizes:product_sizes(*),
                mom_baby_combos(*),
                family_combos(*),
                couple_combos(*),
                addons:product_addons(*),
                baby_size_prices(*)
            `)
            .eq('id', product.id)
            .single();

        if (fetchError) {
            console.error("Error fetching created product:", fetchError);
        }

        revalidateStorefront();
        return NextResponse.json({ product: fullProduct || product }, { status: 201 });

    } catch (error: any) {
        if (error.message === 'Forbidden: Admin access required') {
            return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
        }
        console.error('Products API error (Unknown):', error);
        return NextResponse.json({ error: `Server Error: ${error.message}` }, { status: 500 });
    }
}
