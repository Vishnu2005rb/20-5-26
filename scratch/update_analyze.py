import re
import os

with open('analyze.py', 'r', encoding='utf-8') as f:
    content = f.read()

# 1. Update detect_rating_from_ocr
content = content.replace('return rating if rating > 0 else None', 'return (rating, chosen_y) if rating > 0 else (None, None)')
content = content.replace('return None', 'return (None, None)')

# Fix visual return values
def replace_visual_returns(match):
    return match.group(0).replace("return min(chosen['count'], 5)", "return (min(chosen['count'], 5), chosen['avg_y'])")

content = re.sub(r'def detect_rating_visual.*?log\("No star row found"\)\n    return \(None, None\)', lambda m: m.group(0), content, flags=re.DOTALL)
# A bit dangerous with regex, let's just do targeted replaces for visual

# Let's construct a cleaner way to update the file:
