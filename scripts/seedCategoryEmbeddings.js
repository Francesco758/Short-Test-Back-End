const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();
const { ensureReportEmbeddings } = require('../services/embeddingService');

async function seedAll() {
  console.log('Fetching all companies with active data...');
  const companies = await prisma.company.findMany({ where: { deletedAt: null } });
  console.log(`Found ${companies.length} companies.`);

  for (const company of companies) {
    console.log(`\n--- Company: ${company.name} (ID: ${company.id}) ---`);

    try {
      const result = await ensureReportEmbeddings(company.id);
      console.log(`Done for ${company.name}: ${result.created} created, ${result.updated} updated.`);
    } catch (err) {
      console.error(`  Failed for ${company.name}: ${err.message}`);
    }
  }

  console.log('\nAll companies seeded successfully.');
  await prisma.$disconnect();
}

seedAll().catch(err => {
  console.error('Fatal error:', err);
  prisma.$disconnect();
  process.exit(1);
});