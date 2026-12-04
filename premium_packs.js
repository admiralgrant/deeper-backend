// Deeper premium question packs — served from the API so they stay locked for free players.
// [question, [4 options], correctIndex]
module.exports = {
  doctrine: {
    title: 'Doctrine & Theology',
    blurb: 'Trinity, salvation, covenants, and the core doctrines of the faith.',
    questions: [
      ["Which word means 'God became flesh'?", ['Transfiguration', 'Incarnation', 'Ascension', 'Justification'], 1],
      ['The doctrine that God is three persons in one being is called…', ['The Trinity', 'The Triad', 'Modalism', 'The Godhead council'], 0],
      ["Being saved by faith alone through grace alone is called…", ['Sanctification', 'Glorification', 'Justification', 'Adoption'], 2],
      ["What does 'imputation' mean in salvation?", ['God removes the law', 'Christ\u2019s righteousness is counted as ours', 'Sins are made lawful', 'Baptism forgives sins'], 1],
      ['Which covenant did God make with Noah?', ['The Mosaic covenant', 'The rainbow covenant', 'The covenant of salt', 'The Davidic covenant'], 1],
      ['The covenant of grace was progressively revealed to all EXCEPT…', ['Abraham', 'Moses', 'David', 'Pharaoh'], 3],
      ["What does 'sanctification' mean?", ['Made righteous at once', 'Being set apart and made holy over time', 'Becoming sinless instantly', 'Receiving the Holy Spirit'], 1],
      ['Arianism taught that Jesus was…', ['Equal with the Father', 'A created being', 'Only a prophet', 'Two persons'], 1],
      ["The Nicene Creed says Christ is 'begotten, not…'", ['created', 'conceived', 'sent', 'appointed'], 0],
      ["Which is a fruit of the Spirit?", ['Legalism', 'Self-control', 'Ambition', 'Zealotry'], 1],
    ],
  },
  history: {
    title: 'Church History',
    blurb: 'Reformation, early church, missionaries, and the Bible\u2019s journey to your language.',
    questions: [
      ["Who nailed the 95 Theses in Wittenberg in 1517?", ['John Calvin', 'Martin Luther', 'Ulrich Zwingli', 'John Knox'], 1],
      ["What does 'sola scriptura' mean?", ['Scripture alone', 'Faith alone', 'Grace alone', 'Glory alone'], 0],
      ['The Council of Nicaea met in which year?', ['AD 325', 'AD 410', 'AD 451', 'AD 590'], 0],
      ['Who translated the first complete English Bible from the original languages?', ['William Tyndale', 'John Wycliffe', 'King James', 'Miles Coverdale'], 0],
      ["Augustine of Hippo wrote which famous autobiography?", ['City of God', 'Confessions', 'Institutes', 'Summa Theologica'], 1],
      ["John Calvin's magnum opus was called…", ['The Institutes', 'The Pilgrim\u2019s Progress', 'The Bondage of the Will', 'The City of God'], 0],
      ["The Great Awakening preacher who toured America and Britain was…", ['Charles Spurgeon', 'George Whitefield', 'John Wesley', 'Dwight Moody'], 1],
      ['The Methodist movement was led by which brothers?', ['The Wesley brothers', 'The Wesley and Whitefield', 'The Walden brothers', 'The Moody brothers'], 0],
      ["The printing of the Gutenberg Bible happened around…", ['AD 1200', 'AD 1350', 'AD 1455', 'AD 1600'], 2],
      ["Who was the first African bishop in modern missionary history, consecrated in 1864?", ['Ajayi Crowther', 'Samuel Morris', 'Simon Kimbangu', 'Apolo Kivebulaya'], 0],
    ],
  },
  languages: {
    title: 'Original Languages',
    blurb: 'Hebrew, Aramaic and Greek: what the words actually mean.',
    questions: [
      ["The Hebrew word 'shalom' means…", ['Peace and wholeness', 'Blessing', 'Sacrifice', 'Joy'], 0],
      ["The Greek word 'agape' means…", ['Brotherly love', 'Self-giving, unconditional love', 'Romantic love', 'Hospitality'], 1],
      ["The Hebrew name 'Yeshua' means…", ['God with us', 'The Lord saves', 'Servant of God', 'Prince of Peace'], 1],
      ["The Greek 'logos' in John 1 is best translated…", ['Love', 'Word / reason', 'Light', 'Spirit'], 1],
      ["The Hebrew 'hesed' means…", ['Wrath', 'Steadfast covenant love', 'Fear', 'Justice'], 1],
      ["The word 'Christ' comes from 'Christos', meaning…", ['King', 'Anointed One', 'Saviour', 'Teacher'], 1],
      ["The Hebrew word 'ruach' means…", ['Water', 'Spirit / breath / wind', 'Fire', 'Light'], 1],
      ["The Greek 'metanoia' (repentance) means…", ['Feeling sorry', 'A change of mind and direction', 'Confession', 'Fasting'], 1],
      ["'Elohim' is…", ['A single name for one god among many', 'A plural-form Hebrew word used for the true God', 'An angelic title', 'A place name'], 1],
      ["The New Testament word for 'church', 'ekklesia', means…", ['A building', 'The called-out assembly', 'A denomination', 'A festival'], 1],
    ],
  },
};
