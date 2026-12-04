import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from 'generated/prisma/client';

type FaqText = [question: string, answer: string];

const websiteFaqs: FaqText[] = [
  [
    'How do I track my order?',
    'Open My Orders and select the order to see its latest status.',
  ],
  [
    'Can I save items for later?',
    'Add a product to your wishlist to find it again from your account.',
  ],
  [
    'How do I change my shipping address?',
    'Open Shipping Addresses in your account to edit or add an address before checkout.',
  ],
  [
    'Where can I see my payment options?',
    'Check the payment options shown during checkout before placing your order.',
  ],
  [
    'How do I contact support?',
    'Open Support Chat from your account and share your order number if your question is about an order.',
  ],
];

const productFaqs = {
  'men-t-shirts-product-1': [
    [
      'How do I choose my size?',
      'Check the available size options on the product page before adding the T-shirt to your cart.',
    ],
    [
      'How should I wash this T-shirt?',
      'Follow the instructions on the care label inside the garment.',
    ],
  ],
  'men-sneakers-product-1': [
    [
      'How can I see available sneaker sizes?',
      'Open the size selector on the product page to see the available options.',
    ],
    [
      'How do I clean these sneakers?',
      'Use the care instructions supplied with the shoes.',
    ],
  ],
  'dashboard-demo-wireless-headphones': [
    [
      'How do I pair the headphones?',
      'Enable Bluetooth on your device and follow the pairing instructions supplied with the headphones.',
    ],
    [
      'How can I check what comes in the box?',
      'Check the product description or ask support to confirm the included accessories.',
    ],
  ],
  'dashboard-demo-backpack': [
    [
      'Will this backpack fit my laptop?',
      'Compare your laptop measurements with the compartment dimensions listed on the product page, if available.',
    ],
    [
      'How do I clean this backpack?',
      'Check the care label for cleaning instructions before washing.',
    ],
  ],
  'dashboard-demo-water-bottle': [
    [
      'Is this bottle dishwasher safe?',
      'Check the care instructions for both the bottle and lid before using a dishwasher.',
    ],
    [
      'Where can I find the bottle capacity?',
      'Check the specifications on the product page for the listed capacity.',
    ],
  ],
} satisfies Record<string, FaqText[]>;

async function seedFaqs() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString)
    throw new Error('Set DATABASE_URL to your development database.');

  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString }),
  });
  try {
    const result = await prisma.$transaction(async (tx) => {
      // Serialize FAQ seed runs so they cannot insert the same demo question twice.
      await tx.$queryRaw`SELECT 1::int AS locked FROM pg_advisory_xact_lock(582417363::bigint)`;
      const slugs = Object.keys(productFaqs) as (keyof typeof productFaqs)[];
      const products = await tx.product.findMany({
        where: { slug: { in: slugs }, productStatus: true },
        select: { id: true, slug: true },
      });
      const productIds = new Map(
        products.map((product) => [product.slug, product.id]),
      );
      const groups = [{ productId: null as number | null, faqs: websiteFaqs }];
      for (const slug of slugs) {
        const productId = productIds.get(slug);
        if (productId !== undefined)
          groups.push({ productId, faqs: productFaqs[slug] });
      }

      const existing = await tx.faq.findMany({
        where: { OR: groups.map(({ productId }) => ({ productId })) },
        select: { productId: true, question: true },
      });
      const existingKeys = new Set(
        existing.map(({ productId, question }) =>
          JSON.stringify([productId, question]),
        ),
      );
      const rows = groups.flatMap(({ productId, faqs }) =>
        faqs.map(([question, answer], sortOrder) => ({
          productId,
          question,
          answer,
          sortOrder,
        })),
      );
      const missing = rows.filter(
        ({ productId, question }) =>
          !existingKeys.has(JSON.stringify([productId, question])),
      );
      if (missing.length) await tx.faq.createMany({ data: missing });
      return {
        inserted: missing.length,
        alreadyPresent: rows.length - missing.length,
        matchedProducts: products.map(({ slug }) => slug),
      };
    });
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

void seedFaqs().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
