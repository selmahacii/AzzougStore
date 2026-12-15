import { NextRequest, NextResponse } from 'next/server';
import { revalidateTag } from 'next/cache';

export const dynamic = 'force-dynamic';

/**
 * Tiny Node.js endpoint invoked asynchronously by the Edge API proxy ONLY when
 * an authenticated admin mutation changes products, stores, landing pages, or
 * meta-ads public config — keeping all regular /api/v1/* traffic off Fluid Compute.
 */
export async function POST(request: NextRequest) {
  const expected = process.env.INTERNAL_API_KEY;
  const provided = request.headers.get('x-internal-key');
  if (!expected || provided !== expected) {
    return NextResponse.json({ success: false }, { status: 401 });
  }

  try {
    const body = await request.json();
    const tags: unknown = body?.tags;
    if (!Array.isArray(tags)) {
      return NextResponse.json({ success: false }, { status: 400 });
    }
    for (const tag of tags) {
      if (typeof tag === 'string' && tag.length > 0 && tag.length <= 128) {
        try {
          revalidateTag(tag);
        } catch {
          // ignore invalidation errors
        }
      }
    }
    return NextResponse.json({ success: true });
  } catch {
    return NextResponse.json({ success: false }, { status: 400 });
  }
}
