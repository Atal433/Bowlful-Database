// Email automation seed data — 3 templates for the Database Email section.
// Emails are queued-only demo until an email service is connected at launch.
// No prices or promo codes are invented here; offers are kept generic so
// the real details are filled in when each campaign is created.

const AUTOMATIONS = [
  {
    key: 'holiday_discount',
    subjectTemplate: 'A little something for the holidays, from Bowlful',
    bodyTemplate:
      'Hi {{firstName}},\n\n' +
      'The holidays are here, and we wanted to say thanks for being part of Bowlful.\n\n' +
      'We have a holiday offer for you — a discount on your next order. Check your account to see it, and use it before it ends.\n\n' +
      'Fresh meals, ready in minutes, delivered to your door. That is one less thing to think about this season.\n\n' +
      'Questions? Email us at hello@bowlful.ca — we reply personally.\n\n' +
      'Eat well. Live more.\n\n' +
      'Bowlful Team',
    isActive: true,
  },
  {
    key: 'new_promotion',
    subjectTemplate: 'Something new from Bowlful',
    bodyTemplate:
      'Hi {{firstName}},\n\n' +
      'We have a new promotion running at Bowlful, and we wanted you to hear about it first.\n\n' +
      'Check your account to see the offer and how it works. Fresh meals, delivered twice a week — Sunday and Wednesday — ready in minutes.\n\n' +
      'Questions? Email us at hello@bowlful.ca — we reply personally.\n\n' +
      'Eat well. Live more.\n\n' +
      'Bowlful Team',
    isActive: true,
  },
  {
    key: 'friday_meal_reminder',
    subjectTemplate: 'Pick your meals by Friday, 11:59 PM',
    bodyTemplate:
      'Hi {{firstName}},\n\n' +
      'A quick reminder: pick your meals for next week by Friday at 11:59 PM Pacific.\n\n' +
      'Sign in to your account, choose your meals for Monday to Friday, and we will take care of the rest. If you miss the deadline, we will choose for you based on what you have ordered before — but your own picks are always better.\n\n' +
      'Sunday delivery covers your Monday–Wednesday meals. Wednesday delivery covers your Thursday–Friday meals.\n\n' +
      'Questions? Email us at hello@bowlful.ca — we reply personally.\n\n' +
      'Eat well. Live more.\n\n' +
      'Bowlful Team',
    isActive: true,
  },
];

module.exports = { AUTOMATIONS };
