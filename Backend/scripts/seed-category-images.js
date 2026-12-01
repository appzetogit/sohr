/**
 * Fill in missing category images.
 *
 *   node scripts/seed-category-images.js            # apply
 *   node scripts/seed-category-images.js --dry-run  # show what would change
 *
 * Only categories with an EMPTY image are touched, so images an admin uploaded are
 * never overwritten and the script is safe to re-run.
 *
 * Source of each image, in order:
 *   1. NAME_TO_IMAGE below (for the SOHR menu categories, whose dishes have no photos);
 *      the path is relative to UPLOAD_BASE_URL and must already exist on disk.
 *   2. The photo of the first dish in that category that has one.
 * A category with neither is left empty and reported.
 */
import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import { FoodCategory } from '../src/modules/food/admin/models/category.model.js';
import { FoodItem } from '../src/modules/food/admin/models/food.model.js';

const DRY_RUN = process.argv.includes('--dry-run');
const mongoUri = process.env.MONGO_URI || process.env.MONGODB_URI;
if (!mongoUri) throw new Error('Missing MONGO_URI or MONGODB_URI in Backend/.env');

const uploadRoot = process.env.UPLOAD_STORAGE_ROOT || (process.env.NODE_ENV === 'production' ? '/var/www/uploads' : 'uploads');
const publicBase = (process.env.PUBLIC_APP_URL || 'https://sohr.in').replace(/\/+$/, '');
const uploadBaseUrl = String(process.env.UPLOAD_BASE_URL || '/uploads').replace(/\/+$/, '');
const toUrl = (rel) => {
    const base = /^https?:\/\//i.test(uploadBaseUrl) ? uploadBaseUrl : `${publicBase}${uploadBaseUrl}`;
    return `${base}/${rel}`;
};

/** Closest existing dish photo for categories whose own dishes have no photo. */
const NAME_TO_IMAGE = {
    'Indian Breads': 'food/seed/indore/indore-test-kitchen--butter-roti.jpg',
    'Paneer Specialities': 'food/seed/indore/indore-test-kitchen--paneer-butter-masala.jpg',
    'Breakfast & Paratha': 'food/seed/indore/indore-test-kitchen--indori-poha-jalebi.jpg',
    'Vegetarian Main Course': 'food/seed/indore/chappan-thali-house--gatte-ki-sabzi.jpg',
    'Sandwich, Chinese & Maggi': 'food/seed/indore/rajwada-pizza-co--cheese-garlic-bread.jpg',
    'Raita, Pulao & Biryani': 'food/seed/indore/indore-test-kitchen--jeera-rice.jpg',
    'Dal & Rice': 'food/seed/indore/chappan-thali-house--dal-tadka.jpg'
    // 'Tandoori Starters & Chaap': no matching photo yet — upload one from the admin panel.
};

await mongoose.connect(mongoUri);

const categories = await FoodCategory.find({ $or: [{ image: { $exists: false } }, { image: '' }, { image: null }] })
    .select('name image restaurantId')
    .lean();

let updated = 0;
const missing = [];
for (const cat of categories) {
    let image = '';
    let source = '';

    const rel = NAME_TO_IMAGE[cat.name];
    if (rel) {
        if (fs.existsSync(path.join(uploadRoot, rel))) {
            image = toUrl(rel);
            source = 'mapped';
        } else {
            console.warn(`  ! mapped file not found on disk: ${rel}`);
        }
    }
    if (!image) {
        const dish = await FoodItem.findOne({ categoryId: cat._id, image: { $nin: [null, ''] } })
            .sort({ createdAt: 1 })
            .select('name image')
            .lean();
        if (dish) {
            image = dish.image;
            source = `dish "${dish.name}"`;
        }
    }

    if (!image) {
        missing.push(cat.name);
        continue;
    }
    console.log(`${DRY_RUN ? '[dry] ' : ''}${cat.name} <- ${source}: ${image}`);
    if (!DRY_RUN) {
        await FoodCategory.updateOne({ _id: cat._id, image: cat.image ?? '' }, { $set: { image } });
        // updateOne above skips docs where the field is absent; cover that case too.
        await FoodCategory.updateOne({ _id: cat._id, image: { $exists: false } }, { $set: { image } });
    }
    updated += 1;
}

console.log(`\n${DRY_RUN ? 'Would update' : 'Updated'} ${updated} of ${categories.length} categories without an image.`);
if (missing.length) console.log(`Still without an image: ${missing.join(', ')}`);

await mongoose.disconnect();
