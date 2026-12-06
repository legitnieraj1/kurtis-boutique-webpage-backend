import { Suspense } from "react";
import { Loader2 } from "lucide-react";
import { createSupabasePublic } from "@/lib/supabase/server";
import { fetchCategoriesWithProducts } from "@/lib/productCategories";
import { ShopClient } from "./ShopClient";
import { Product, Category } from "@/types";

// ISR: statically render shop page, re-generate in background every 1 hour.
// Category filtering and sorting happen client-side on the pre-fetched list.
// Admin mutations already call revalidatePath() on edit, so 1-hour fallback is sufficient.
export const revalidate = 3600;

async function getShopData() {
    const supabase = createSupabasePublic();

    const [productsRes, categoriesRes] = await Promise.all([
        supabase
            .from("products")
            .select(`
                id,
                slug,
                name,
                price,
                discount_price,
                stock_remaining,
                is_new,
                is_active,
                display_order,
                created_at,
                category_id,
                category_ids,
                category:categories(id, name, slug),
                images:product_images(id, image_url, display_order, color)
            `)
            .eq("is_active", true)
            .order("display_order", { ascending: true })
            .order("created_at", { ascending: false }),
        fetchCategoriesWithProducts(supabase),
    ]);

    return {
        products: (productsRes.data || []) as unknown as Product[],
        categories: (categoriesRes.data || []) as unknown as Category[],
    };
}

export default async function ShopPage() {
    const { products, categories } = await getShopData();

    return (
        <Suspense fallback={<div className="min-h-screen flex items-center justify-center"><Loader2 className="animate-spin" /></div>}>
            <ShopClient initialProducts={products} initialCategories={categories} />
        </Suspense>
    );
}
