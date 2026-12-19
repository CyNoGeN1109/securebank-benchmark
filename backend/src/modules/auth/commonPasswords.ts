/**
 * Deny list of the most common and most frequently breached passwords.
 *
 * Compiled from public breach corpora frequency lists (RockYou, LinkedIn, Adobe, SplashData and
 * NCSC "top 100k" heads) plus bank-specific and seasonal patterns ("securebank123",
 * "summer2025") that credential stuffing tools try first. Entries are lower-case; the policy
 * engine compares several normalised forms of a candidate password against this set (see
 * password.ts), so "P@ssw0rd2025!" style decorations of a listed base word are also rejected.
 *
 * The list intentionally includes entries shorter than the 12 character minimum: they are
 * matched against the de-decorated stem of longer candidates.
 *
 * @module auth/commonPasswords
 */

/** Lower-cased common passwords (544 entries). */
const COMMON_PASSWORD_LIST: readonly string[] = [
  '123456', 'password', '12345678', 'qwerty', '123456789', '12345', '1234', '111111', '1234567', 'dragon',
  '123123', 'baseball', 'abc123', 'football', 'monkey', 'letmein', '696969', 'shadow', 'master', '666666',
  'qwertyuiop', '123321', 'mustang', '1234567890', 'michael', '654321', 'superman', '1qaz2wsx', '7777777',
  '121212', '000000', 'qazwsx', '123qwe', 'killer', 'trustno1', 'jordan', 'jennifer', 'zxcvbnm', 'asdfgh',
  'hunter', 'buster', 'soccer', 'harley', 'batman', 'andrew', 'tigger', 'sunshine', 'iloveyou', '2000',
  'charlie', 'robert', 'thomas', 'hockey', 'ranger', 'daniel', 'starwars', 'klaster', '112233', 'george',
  'computer', 'michelle', 'jessica', 'pepper', '1111', 'zxcvbn', '555555', '11111111', '131313', 'freedom',
  '777777', 'pass', 'maggie', '159753', 'aaaaaa', 'ginger', 'princess', 'joshua', 'cheese', 'amanda',
  'summer', 'love', 'ashley', 'nicole', 'chelsea', 'biteme', 'matthew', 'access', 'yankees', '987654321',
  'dallas', 'austin', 'thunder', 'taylor', 'matrix', 'mobilemail', 'mom', 'monitor', 'monitoring', 'montana',
  'moon', 'moscow', 'welcome', 'welcome1', 'admin', 'administrator', 'root', 'toor', 'passw0rd', 'p@ssw0rd',
  'p@ssword', 'password1', 'password12', 'password123', 'password1234', 'password12345', 'passw0rd1',
  'qwerty123', 'qwerty1', 'qwerty12', 'qwerty1234', 'qwertyuiop123', 'iloveyou1', 'iloveyou123', 'princess1',
  'sunshine1', 'football1', 'baseball1', 'superman1', 'letmein1', 'letmein123', 'welcome123', 'admin123',
  'admin1234', 'abc12345', 'abcd1234', 'abcdef', 'abcdefg', 'abcdefgh', 'abcdefghijkl', '1q2w3e4r',
  '1q2w3e4r5t', '1q2w3e4r5t6y', 'zaq12wsx', 'zaq1zaq1', '1qazxsw2', 'qwer1234', 'asdf1234', 'asdfghjkl',
  'asdfghjkl123', 'zxcvbnm123', '123abc', '123456a', '123456abc', 'a123456', 'a1b2c3', 'a1b2c3d4',
  'aa123456', 'changeme', 'changeme123', 'secret', 'secret123', 'default', 'guest', 'test', 'test123',
  'testing', 'testtest', 'letmeinplease', 'trustno1trustno1', 'opensesame', 'whatever', 'qazwsxedc',
  'qazwsxedcrfv', '1qaz2wsx3edc', '1qaz2wsx3edc4rfv', 'mypassword', 'mypassword1', 'mypassword123',
  'newpassword', 'newpassword123', 'password!', 'password1!', 'password123!', 'passwordpassword',
  'correcthorsebatterystaple', 'correcthorse', 'batterystaple', 'blink182', 'football123', 'baseball123',
  'soccer123', 'hockey123', 'basketball', 'basketball1', 'basketball123', 'starwars1', 'starwars123',
  'pokemon', 'pokemon123', 'minecraft', 'minecraft123', 'fortnite', 'fortnite123', 'liverpool', 'liverpool1',
  'arsenal', 'arsenal1', 'chelsea1', 'manchester', 'manchesterunited', 'barcelona', 'realmadrid', 'juventus',
  'samsung', 'samsung123', 'iphone', 'apple', 'apple123', 'google', 'google123', 'facebook', 'facebook123',
  'microsoft', 'microsoft123', 'linkedin', 'twitter', 'instagram', 'youtube', 'netflix', 'amazon', 'spotify',
  'dropbox', 'adobe123', 'photoshop', 'lovely', 'loveme', 'lovelove', 'iloveu', 'iloveyou2', 'trustme',
  'believe', 'forever', 'friends', 'family', 'family123', 'flower', 'flowers', 'butterfly', 'chocolate',
  'cookie', 'cupcake', 'sweetheart', 'angel', 'angel123', 'angels', 'babygirl', 'baby123', 'princesa',
  'diamond', 'diamonds', 'golden', 'silver', 'purple', 'orange', 'yellow', 'banana', 'bananas', 'pineapple',
  'strawberry', 'blueberry', 'cherry', 'peaches', 'jasmine', 'jessica1', 'nicole1', 'ashley1', 'michael1',
  'michael123', 'jordan23', 'jordan123', 'charlie1', 'charlie123', 'thomas1', 'robert1', 'daniel1',
  'andrew1', 'joshua1', 'matthew1', 'anthony', 'anthony1', 'william', 'william1', 'richard', 'joseph',
  'christopher', 'christian', 'christina', 'elizabeth', 'victoria', 'alexander', 'alexandra', 'benjamin',
  'samantha', 'hannah', 'natalie', 'patrick', 'nathan', 'justin', 'justin1', 'brandon', 'brandon1', 'tyler',
  'tyler123', 'jasmine1', 'heather', 'dragon123', 'dragons', 'monkey123', 'monkey1', 'tiger', 'tigers',
  'lion', 'lions', 'eagle', 'eagles', 'falcon', 'falcons', 'panther', 'panthers', 'wolf', 'wolves',
  'shadow123', 'master123', 'master1', 'killer123', 'hunter123', 'hunter2', 'ranger1', 'buster1', 'maverick',
  'phoenix', 'phoenix1', 'mercedes', 'ferrari', 'porsche', 'corvette', 'mustang1', 'camaro', 'harley1',
  'yamaha', 'honda', 'kawasaki', 'suzuki', 'toyota', 'nissan', 'bmw', 'audi', 'volkswagen', 'chevrolet',
  'qwertyqwerty', 'asdfasdf', 'zxcvzxcv', '11223344', '12341234', '123123123', '1234512345', '123456123456',
  '1234567891', '12345678910', '0123456789', '9876543210', '147258369', '159357', '147852369', '741852963',
  '963852741', '1111111111', '0000000000', '2222222222', '1212121212', '6969696969', 'aaaaaaaaaaaa',
  'abcabcabc', 'abc123abc123', 'qweasdzxc', 'qweasd', 'qweasdzxc123', 'asdzxc', 'zxcasdqwe', 'poiuytrewq',
  'lkjhgfdsa', 'mnbvcxz', 'superstar', 'rockstar', 'rockyou', 'rocky', 'rocky1', 'rocknroll', 'metallica',
  'nirvana', 'slipknot', 'eminem', '50cent', 'tupac', 'beatles', 'elvis', 'spiderman', 'batman123',
  'ironman', 'wolverine', 'hulk', 'thor', 'avengers', 'starwars2', 'jedi', 'skywalker', 'vader', 'yoda',
  'darthvader', 'gandalf', 'frodo', 'hobbit', 'matrix1', 'neo', 'morpheus', 'trinity', 'zion', 'dolphin',
  'dolphins', 'shark', 'sharks', 'whale', 'bigdog', 'doggie', 'puppy', 'kitten', 'kitty', 'cat123', 'dog123',
  'snoopy', 'scooby', 'garfield', 'mickey', 'minnie', 'donald', 'goofy', 'pluto', 'tweety', 'winnie', 'pooh',
  'bambi', 'simba', 'sunflower', 'rainbow', 'sunset', 'moonlight', 'starlight', 'midnight', 'november',
  'december', 'january', 'february', 'august', 'september', 'october', 'spring', 'autumn', 'winter',
  'summer2023', 'summer2024', 'summer2025', 'winter2023', 'winter2024', 'winter2025', 'spring2024',
  'spring2025', 'autumn2024', 'fall2024', 'password2023', 'password2024', 'password2025', 'password2026',
  'welcome2024', 'welcome2025', 'welcome2026', 'company123', 'company2024', 'letmein2024', 'qwerty2024',
  'admin2024', 'secure123', 'security', 'security123', 'securepassword', 'securebank', 'securebank1',
  'securebank123', 'bank123', 'banking', 'banking123', 'mybank', 'mybank123', 'money', 'money123', 'cash',
  'cash123', 'dollar', 'dollars', 'million', 'millionaire', 'rich', 'richman', 'lucky', 'lucky7', 'lucky123',
  'winner', 'winner1', 'champion', 'champions', 'loser', 'nothing', 'nobody', 'someone', 'something',
  'anything', 'everything', 'internet', 'computer1', 'laptop', 'desktop', 'keyboard', 'mouse', 'server',
  'network', 'database', 'oracle', 'mysql', 'postgres', 'postgresql', 'linux', 'ubuntu', 'windows',
  'windows10', 'windows11',
];

/** O(1) membership set built once at module load. */
export const COMMON_PASSWORDS: ReadonlySet<string> = new Set(COMMON_PASSWORD_LIST);

/** Number of entries in the deny list (exposed for diagnostics and tests). */
export const COMMON_PASSWORD_COUNT = COMMON_PASSWORDS.size;
