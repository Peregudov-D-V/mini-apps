/* names.js — база имён для рас: по десятку на каждый пол.
 *
 * Ключ — английское имя расы (то же, что tEn в data/catalog.js). Внутри два
 * списка: m — мужские, f — женские. Каждое имя записано парой «по-русски|in English»,
 * так что надпись подстраивается под язык страницы.
 *
 * Имена взяты из известных книг и игр (Толкин, Dragonlance, Забытые королевства,
 * Warcraft) и досочинены под характер расы. Всего 16 рас × 10 + 10 = 320 имён.
 */
window.NAMES = {
  'Human': {
    m: ['Альрик|Alric', 'Балдрик|Baldric', 'Седрик|Cedric', 'Дарий|Darius', 'Эдмунд|Edmund',
        'Гарет|Gareth', 'Харвин|Harwin', 'Марк|Marcus', 'Рейнальд|Reynald', 'Тристан|Tristan'],
    f: ['Аделия|Adelia', 'Беатрис|Beatrice', 'Сесилия|Cecily', 'Дария|Daria', 'Элеонора|Eleanor',
        'Изабель|Isabel', 'Маргарита|Margaret', 'Розамунда|Rosalind', 'Сибилла|Sybil', 'Изольда|Ysolde']
  },
  'Elf': {
    m: ['Леголас|Legolas', 'Элронд|Elrond', 'Трандуил|Thranduil', 'Келеборн|Celeborn', 'Халдир|Haldir',
        'Глорфиндел|Glorfindel', 'Эрестор|Erestor', 'Линдир|Lindir', 'Амрот|Amroth', 'Феанор|Fëanor'],
    f: ['Галадриэль|Galadriel', 'Арвен|Arwen', 'Лютиэн|Lúthien', 'Идриль|Idril', 'Эльвинг|Elwing',
        'Ниэнна|Nienna', 'Аредэль|Aredhel', 'Финдуилас|Finduilas', 'Нимродэль|Nimrodel', 'Келебриан|Celebrían']
  },
  'Dwarf': {
    m: ['Торин|Thorin', 'Балин|Balin', 'Двалин|Dwalin', 'Гимли|Gimli', 'Глоин|Glóin',
        'Кили|Kíli', 'Бофур|Bofur', 'Дори|Dori', 'Нори|Nori', 'Грим|Grim'],
    f: ['Диса|Dís', 'Хельга|Helga', 'Брунни|Brunni', 'Дагни|Dagni', 'Хильде|Hilde',
        'Торга|Torga', 'Ингрид|Ingrid', 'Сигрун|Sigrun', 'Герда|Gerda', 'Ульрика|Ulrika']
  },
  'Halfling': {
    m: ['Бильбо|Bilbo', 'Фродо|Frodo', 'Сэмуайз|Samwise', 'Мериадок|Meriadoc', 'Перегрин|Peregrin',
        'Фолко|Folco', 'Хэмфаст|Hamfast', 'Лото|Lotho', 'Одо|Odo', 'Фредегар|Fredegar'],
    f: ['Рози|Rosie', 'Лобелия|Lobelia', 'Пэрл|Pearl', 'Первинка|Pervinca', 'Маргаритка|Marigold',
        'Эланор|Elanor', 'Бриллиант|Diamond', 'Лилия|Lily', 'Дейзи|Daisy', 'Примула|Primula']
  },
  'Dragonborn': {
    m: ['Арджан|Arjhan', 'Баласар|Balasar', 'Геш|Ghesh', 'Хескан|Heskan', 'Крив|Kriv',
        'Медраш|Medrash', 'Надарр|Nadarr', 'Панджед|Pandjed', 'Рогар|Rhogar', 'Торинн|Torinn'],
    f: ['Акра|Akra', 'Бири|Biri', 'Даар|Daar', 'Фариде|Farideh', 'Харанн|Harann',
        'Хавилар|Havilar', 'Джери|Jheri', 'Кава|Kava', 'Коринн|Korinn', 'Нала|Nala']
  },
  'Gnome': {
    m: ['Боддинок|Boddynock', 'Димбл|Dimble', 'Фонкин|Fonkin', 'Глим|Glim', 'Джебеддо|Jebeddo',
        'Намфудл|Namfoodle', 'Рундар|Roondar', 'Сибо|Seebo', 'Ренн|Wrenn', 'Зук|Zook'],
    f: ['Бимпиннотин|Bimpnottin', 'Брина|Breena', 'Карамип|Caramip', 'Дувамил|Duvamil', 'Эллиджобелл|Ellyjobell',
        'Лупмоттин|Loopmottin', 'Марднаб|Mardnab', 'Нисса|Nissa', 'Ройвин|Roywyn', 'Тана|Tana']
  },
  'Half-elf': {
    m: ['Аэлрик|Aelric', 'Бран|Bran', 'Корвин|Corvin', 'Домерик|Domeric', 'Эван|Ewan',
        'Йорунд|Jorund', 'Каэль|Kael', 'Лоркан|Lorcan', 'Родерик|Roderic', 'Вален|Valen'],
    f: ['Аэлит|Aelith', 'Бринн|Brynn', 'Кассия|Cassia', 'Дара|Dara', 'Элара|Elara',
        'Фенна|Fenna', 'Изольд|Isolde', 'Лира|Lyra', 'Мира|Mira', 'Селена|Selene']
  },
  'Half-orc': {
    m: ['Денч|Dench', 'Фенг|Feng', 'Гелл|Gell', 'Хенк|Henk', 'Холг|Holg',
        'Имш|Imsh', 'Кет|Keth', 'Круск|Krusk', 'Ронт|Ront', 'Шумп|Shump'],
    f: ['Анака|Anaka', 'Багги|Baggi', 'Эмен|Emen', 'Энгонг|Engong', 'Кансиф|Kansif',
        'Миев|Myev', 'Нига|Neega', 'Овак|Ovak', 'Оунка|Ownka', 'Шаута|Shautha']
  },
  'Tiefling': {
    m: ['Акменос|Akmenos', 'Амнон|Amnon', 'Баракас|Barakas', 'Дамакос|Damakos', 'Экемон|Ekemon',
        'Иадос|Iados', 'Кайрон|Kairon', 'Левкис|Leucis', 'Мелех|Melech', 'Мордай|Mordai'],
    f: ['Акта|Akta', 'Анакис|Anakis', 'Брисеис|Bryseis', 'Криэлла|Criella', 'Дамайя|Damaia',
        'Эа|Ea', 'Каллиста|Kallista', 'Лерисса|Lerissa', 'Макария|Makaria', 'Немея|Nemeia']
  },
  'Goblin': {
    m: ['Грубнак|Grubnak', 'Сник|Snik', 'Ризгуб|Rizgub', 'Могрот|Mogrot', 'Зиб|Zib',
        'Круг|Krug', 'Нарк|Nark', 'Сплот|Splot', 'Туз|Tuz', 'Гриш|Grish'],
    f: ['Никки|Nikki', 'Скрил|Skreel', 'Бага|Baga', 'Зуза|Zuza', 'Мив|Miv',
        'Рикка|Rikka', 'Грекка|Grekka', 'Снагга|Snagga', 'Узгул|Uzgul', 'Тизна|Tizna']
  },
  'Orc': {
    m: ['Громмаш|Grommash', 'Дуротан|Durotan', 'Гаррош|Garrosh', 'Каргат|Kargath', 'Назгрел|Nazgrel',
        'Горн|Gorn', 'Углук|Ugluk', 'Гришнак|Grishnakh', 'Зог|Zog', 'Моктар|Mok\'tar'],
    f: ['Гарона|Garona', 'Драка|Draka', 'Агра|Aggra', 'Шакка|Shakka', 'Урга|Urga',
        'Зула|Zula', 'Мокра|Mokra', 'Хеда|Heda', 'Рагна|Ragna', 'Тора|Tora']
  },
  'Drow': {
    m: ['Дзирт|Drizzt', 'Закнафейн|Zaknafein', 'Джарлакс|Jarlaxle', 'Риззен|Rizzen', 'Динин|Dinin',
        'Рилд|Ryld', 'Фараун|Pharaun', 'Громф|Gromph', 'Ксорл|Xorl', 'Велкан|Velkan'],
    f: ['Малис|Malice', 'Вирна|Vierna', 'Бриза|Briza', 'Квентэл|Quenthel', 'Сосумпту|Sos\'umptu',
        'Вайдра|Vhaidra', 'Иллиана|Illiana', 'Ллира|Lliira', 'Зариэль|Zaryel', 'Нездрин|Nezdrin']
  },
  'Aasimar': {
    m: ['Аурелиан|Aurelian', 'Кассиэль|Cassiel', 'Серафим|Seraphim', 'Элиан|Elian', 'Тирэль|Tiriel',
        'Люмиэль|Lumiel', 'Орион|Orion', 'Соларис|Solaris', 'Эзекиель|Ezekiel', 'Брайт|Bright'],
    f: ['Аурелия|Aurelia', 'Серафина|Seraphina', 'Люмина|Lumina', 'Элария|Elaria', 'Тираэль|Tirael',
        'Селеста|Celeste', 'Найра|Naira', 'Вириэль|Viriel', 'Астария|Astaria', 'Халиэль|Haliel']
  },
  'Goliath': {
    m: ['Кет|Keth', 'Вимак|Vimak', 'Аукан|Aukan', 'Гаутак|Gauthak', 'Иликан|Ilikan',
        'Кеоти|Keothi', 'Ло-Каг|Lo-Kag', 'Маннео|Manneo', 'Орило|Orilo', 'Тулмар|Thulmar'],
    f: ['Эглат|Eglath', 'Гаэ-Ал|Gae-Al', 'Ки-Нау|Ki-Nau', 'Мавейт|Maveith', 'Налла|Nalla',
        'Талай|Thalai', 'Ваунея|Vaunea', 'Кани|Kani', 'Меле|Mele', 'Иту|Itu']
  },
  'Tabaxi': {
    m: ['Ашак|Ashak', 'Тецка|Tetzka', 'Куаули|Cualli', 'Иштан|Ishtan', 'Малин|Malin',
        'Некта|Nekta', 'Ошток|Oshtok', 'Палак|Palak', 'Сипак|Sipak', 'Тлалок|Tlaloc'],
    f: ['Ишчель|Ixchel', 'Науи|Nahui', 'Кетцаль|Quetzal', 'Шоч|Xoch', 'Ицпа|Itzpa',
        'Малиналь|Malinal', 'Неми|Nemi', 'Ошун|Oshun', 'Сиу|Siu', 'Ткани|Tkani']
  },
  'Kobold': {
    m: ['Мипу|Meepo', 'Дикин|Deekin', 'Снив|Sniv', 'Крик|Krik', 'Гноу|Gnaw',
        'Зиз|Ziz', 'Тикк|Tikk', 'Врикс|Wrix', 'Крук|Krook', 'Скрит|Skrit'],
    f: ['Ника|Neeka', 'Сиси|Sissi', 'Тика|Tika', 'Ври|Vree', 'Клу|Kloo',
        'Исса|Issa', 'Рун|Roon', 'Таша|Tasha', 'Зизи|Zizi', 'Скви|Squeek']
  },
  /* звери: у волка, паука и прочей живности нет народа, но имя ей нужно */
  'Beast': {
    m: ['Клык|Fang', 'Серый|Grey', 'Рык|Snarl', 'Бурый|Brown', 'Вихрь|Gale',
        'Коготь|Claw', 'Зуб|Tusk', 'Шрам|Scar', 'Дым|Smoke', 'Кремень|Flint'],
    f: ['Лапа|Paw', 'Буря|Storm', 'Пыль|Dust', 'Луна|Moon', 'Заря|Dawn',
        'Снежинка|Snow', 'Тень|Shadow', 'Звезда|Star', 'Река|River', 'Искра|Spark']
  }
};
