export const smsResources = {
  en: {
    exp5: 'Dear {{fullName}}, your Balcha Gym membership expires in 5 days on {{expiryDate}}. Renew early at the desk to keep your workout streak uninterrupted!',
    exp2: 'Balcha Gym Reminder: {{fullName}}, only 2 days left on your {{plan}} pass! Visit the front desk today for fast renewal.',
    exp0: 'Balcha Gym Alert: {{fullName}}, your membership expires TODAY! Please renew at the desk now to avoid entry interruption.',
    grace: 'Balcha Gym: {{fullName}}, you are in your 3-day grace period. Renew today to keep membership active without interruption!',
    custom: 'Dear {{fullName}}, greetings from Balcha Gym! Please contact the front desk regarding your membership.',
    expired: 'Balcha Gym Notice: {{fullName}}, your membership has expired. Please renew at the desk to continue workout access.',
  },
  am: {
    exp5: 'ውድ {{fullName}}፣ የባልቻ ጂም አባልነትዎ በ5 ቀናት ውስጥ በ{{expiryDate}} ያበቃል። ያለማቋረጥ ስፖርትዎን ለመቀጠል ቀድመው ያድሱ።',
    exp2: 'የባልቻ ጂም ማሳሰቢያ፡ {{fullName}}፣ የ{{plan}} ፓስዎ ሊያበቃ 2 ቀናት ብቻ ቀርተዋል! ዛሬውኑ እድሳት ያድርጉ።',
    exp0: 'አስቸኳይ የባልቻ ጂም ማሳሰቢያ፡ {{fullName}}፣ አባልነትዎ ዛሬ ያበቃል! የመግቢያ መቆራረጥ እንዳያጋጥምዎ አሁኑኑ ያድሱ።',
    grace: 'ባልቻ ጂም፡ {{fullName}}፣ የ3 ቀናት የእፎይታ ጊዜ ላይ ነዎት። አባልነትዎ እንዳይቋረጥ ዛሬውኑ ያድሱ!',
    custom: 'ውድ {{fullName}}፣ ከባልቻ ጂም ሰላምታ! እባክዎ ስለ አባልነትዎ የፊት ዴስክን ያነጋግሩ።',
    expired: 'የባልቻ ጂም ማሳሰቢያ፡ {{fullName}}፣ አባልነትዎ አብቅቷል። ስፖርት ማድረግዎን ለመቀጠል እባክዎ በፊት ዴስክ ያድሱ።',
  },
  om: {
    exp5: 'Kabajamoo {{fullName}}, miseensummaan Balcha Gym keessanii guyyaa 5 keessatti {{expiryDate}} irratti dhumata. Guyyaa kaffaltiin dhumuun dura haaromsadhaa!',
    exp2: 'Yaadachiisa Balcha Gym: {{fullName}}, paasii {{plan}} keessan irratti guyyaa 2 qofatu hafe! Har\'a seensa irratti haaromsadhaa.',
    exp0: 'Beeksisa Balcha Gym: {{fullName}}, miseensummaan keessan HAR\'A dhumata! Tajaajilli akka hin cinneef seensa irratti haaromsadhaa.',
    grace: 'Balcha Gym: {{fullName}}, yeroo dhiifamaa guyyaa 3 keessa jirtu. Miseensummaan keessan akka hin cufamneef har\'a haaromsadhaa!',
    custom: 'Kabajamoo {{fullName}}, nagaa Balcha Gym irraa! Waa\'ee miseensummaa keessanii fuula simannaa qunnamaa.',
    expired: 'Beeksisa Balcha Gym: {{fullName}}, miseensummaan keessan dhumateera. Ispoortiitiin itti fufuun akka danda\'amuuf seensa irraa haaromsadhaa.',
  },
};

export function getSmsTemplate(language, templateName) {
  if (!['en', 'am', 'om'].includes(language)) {
    throw new Error(`Unsupported SMS language: ${language}`);
  }
  return smsResources[language][templateName];
}
