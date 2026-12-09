// Website Content seed data — 11 blocks with Bowlful's real current
// website wording, taken from the live site export (bowlful.html).
// These are editable in the Database; the public site reads them once connected.

const CONTENT_BLOCKS = [
  {
    blockKey: 'hero_title',
    title: 'Hero title',
    section: 'Hero',
    body: 'Fresh Meals Delivered',
    previewArea: 'Homepage hero',
    sortOrder: 1,
  },
  {
    blockKey: 'hero_subtitle',
    title: 'Hero subtitle',
    section: 'Hero',
    body: 'Chef-prepared meals, freshly made and delivered to your door. No cooking. No cleanup. Just good food, ready in minutes.',
    previewArea: 'Homepage hero',
    sortOrder: 2,
  },
  {
    blockKey: 'hero_points',
    title: 'Hero points',
    section: 'Hero',
    body: 'From $69.99/week · 5 meals a week\nDelivered twice a week — Sunday & Wednesday\nReady in minutes — Heat & enjoy\nChef-made — Fresh, never frozen\nProudly Canadian',
    previewArea: 'Homepage hero',
    sortOrder: 3,
  },
  {
    blockKey: 'about_title',
    title: 'About title',
    section: 'About',
    body: 'Made fresh. Made for real life.',
    previewArea: 'About section',
    sortOrder: 4,
  },
  {
    blockKey: 'about_body',
    title: 'About body',
    section: 'About',
    body: 'Bowlful is a locally owned meal-prep company. We make healthy eating easier for busy people — chef-crafted meals, full of flavour, delivered to your door.',
    previewArea: 'About section',
    sortOrder: 5,
  },
  {
    blockKey: 'delivery_title',
    title: 'Delivery title',
    section: 'Delivery',
    body: 'To your door, twice a week.',
    previewArea: 'Delivery section',
    sortOrder: 6,
  },
  {
    blockKey: 'delivery_body',
    title: 'Delivery body',
    section: 'Delivery',
    body: 'Sunday delivery covers your Monday–Wednesday meals. Wednesday delivery covers Thursday–Friday meals. Delivery calculated at checkout.',
    previewArea: 'Delivery section',
    sortOrder: 7,
  },
  {
    blockKey: 'how_it_works',
    title: 'How it works',
    section: 'How it works',
    body: '01 — Choose Your Meals: Pick 5, 10, 15 or 20 main meals per week. Weekly or 4-week billing.\n02 — Add Breakfasts: Add breakfasts if you like, then pick your meals by Friday at 11:59 PM Pacific — for next week on weekly plans, or for your next 4-week cycle on 4-week plans. Missed it? We auto-assign from your saved preferences.\n03 — Delivered Fresh: Sunday delivery covers Monday–Wednesday meals. Wednesday delivery covers Thursday–Friday meals. Heat in minutes and enjoy.',
    previewArea: 'How it works section',
    sortOrder: 8,
  },
  {
    blockKey: 'faq_title',
    title: 'FAQ title',
    section: 'FAQ',
    body: 'Good to know',
    previewArea: 'FAQ section',
    sortOrder: 9,
  },
  {
    blockKey: 'footer_tagline',
    title: 'Footer tagline',
    section: 'Footer',
    body: 'Eat Well. Live More. Fresh Meals Delivered — Proudly Canadian. Freshly prepared.',
    previewArea: 'Site footer',
    sortOrder: 10,
  },
  {
    blockKey: 'meal_storage',
    title: 'Meal storage & reheating',
    section: 'Meal storage',
    body: 'Every meal is sealed in its tray with a clear film, then slid into a thin cardboard sleeve with the green Bowlful design — the sleeve sits a little smaller than the tray, so the black tray edges peek out. Slide the tray out of the sleeve, peel the film, heat for 2–3 minutes, and enjoy.\n\nStorage: Keep meals refrigerated at 4°C or below. Refrigerate immediately after delivery. Follow the recommended storage period provided with your order. Do not leave meals sitting at room temperature.\n\nReheating: Remove any non-microwave-safe packaging. Loosen or remove the sealing film as instructed. Microwave for approximately 2–3 minutes, depending on the meal. Heat until the centre reaches 74°C (165°F). Let stand for 1 minute before eating.\n\nBreakfast: Overnight oats and yogurt parfaits should be eaten cold. Hot breakfast bowls should be reheated thoroughly to 74°C (165°F).',
    previewArea: 'Meal Storage & Reheating page',
    sortOrder: 11,
  },
];

module.exports = { CONTENT_BLOCKS };
